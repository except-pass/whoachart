// Lifecycle control for the single canonical whoachart daemon: start / stop /
// restart / status. The rest of the CLI (src/cli.ts) is a thin HTTP client to
// an ALREADY-running daemon; this module is the only piece that owns the OS
// process — spawning it detached, tracking its pid, and reaping it.
//
// Why this exists: the daemon runs detached under init with no supervisor, so
// "restart it" used to mean hand-running ps/kill/setsid with a long env recipe
// that lived only in an operator's memory. That gap caused a live port-race
// (two launchers grabbing :5330 in the relaunch gap). Here we codify the recipe
// and add an O_EXCL pidfile lock so the common path can't race. The kernel's
// single-listener guarantee on the port remains the hard backstop underneath.
import { spawn, execFileSync } from "node:child_process"
import { openSync, writeSync, closeSync, writeFileSync, readFileSync, unlinkSync, mkdirSync, statSync } from "node:fs"
import { connect } from "node:net"
import { dirname, join, resolve } from "node:path"
import { DEFAULT_PORT } from "./types"

// Repo root derived from THIS module's location, not process.cwd(), so the
// paths below are stable even if the CLI is invoked from a subdirectory. The
// daemon itself still resolves charts/ and the store relative to its cwd, which
// we pin to `root` when spawning (see startDaemon).
const REPO_ROOT = resolve(import.meta.dir, "..")

// Where the daemon serving logic lives — spawned directly (not via `bun start`)
// to avoid the extra `bun start -> bun run` process layer, so the pid we record
// IS the process that binds the port.
const DAEMON_SCRIPT = join(import.meta.dir, "main.ts")

export interface DaemonPaths {
  root: string // cwd for the spawned daemon (charts/, collections/, .whoachart/ resolve from here)
  pidfile: string
  logfile: string
  envfile: string
  script: string // path to main.ts (the real one, even when root is a temp dir in tests)
  port: number
}

// Default paths for the canonical repo-root daemon. Tests override `root`,
// `port`, and the file paths to drive an isolated daemon on an ephemeral port.
export function defaultPaths(port = DEFAULT_PORT, root = REPO_ROOT): DaemonPaths {
  return {
    root,
    pidfile: join(root, ".whoachart", "daemon.pid"),
    logfile: join(root, ".whoachart", "daemon.log"),
    envfile: join(root, ".whoachart.env"),
    script: DAEMON_SCRIPT,
    port,
  }
}

// --- U1: env-file parsing -------------------------------------------------

// Parse a .whoachart.env file (KEY=VALUE, # comments) into a map layered OVER
// process.env at spawn time. Returns {} when the file is absent so the caller
// can emit a friendly "copy the example" message rather than a raw ENOENT.
// Malformed lines (no `=`) are skipped and collected as warnings, not fatal.
export function parseEnvFile(path: string): { env: Record<string, string>; warnings: string[]; exists: boolean } {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    // `exists: false` so the caller can tell "empty config" from "no config"
    // without re-stat'ing the file (an empty but present file is a config).
    return { env: {}, warnings: [], exists: false }
  }
  const env: Record<string, string> = {}
  const warnings: string[] = []
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue // blank or comment
    const eq = line.indexOf("=")
    if (eq === -1) {
      warnings.push(`ignored malformed line (no '='): ${raw}`)
      continue
    }
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    // Strip ONE matching pair of surrounding quotes; inner quotes are preserved.
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) {
      value = value.slice(1, -1)
    }
    if (key) env[key] = value
    else warnings.push(`ignored line with empty key: ${raw}`)
  }
  return { env, warnings, exists: true }
}

// --- U2: pidfile lock + liveness -----------------------------------------

// True iff a process with this pid exists. kill(pid, 0) sends no signal but
// performs the existence + permission check: ESRCH = gone, EPERM = exists but
// not ours (still "alive" for our purposes).
export function isAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// Read the pid recorded in a pidfile. Returns undefined for absent or garbage
// contents (never throws) so callers can treat "no readable pid" uniformly.
export function readPid(pidfile: string): number | undefined {
  try {
    const n = Number(readFileSync(pidfile, "utf8").trim())
    return Number.isInteger(n) && n > 0 ? n : undefined
  } catch {
    return undefined
  }
}

// Best-effort unlink; a missing file is success, not an error.
export function releaseLock(pidfile: string): void {
  try {
    unlinkSync(pidfile)
  } catch {
    /* already gone */
  }
}

export type LockResult = { acquired: true; fd: number } | { acquired: false; holder?: number }

// Atomically claim the pidfile via O_EXCL ("wx"). Two concurrent starts: one
// wins, the loser gets EEXIST. On EEXIST we inspect the recorded holder — if
// it's alive the lock is real (abort); if it's dead the pidfile is stale from a
// crashed daemon, so we unlink and retry ONCE. Returns the open fd on success
// (caller writes the real child pid into it, then closes).
export function acquireLock(pidfile: string): LockResult {
  mkdirSync(dirname(pidfile), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(pidfile, "wx")
      // Stamp our own pid immediately so a racing start sees a LIVE holder in
      // the window before the child pid is written, rather than an empty file
      // it would misread as stale and delete out from under us.
      writeSync(fd, String(process.pid))
      return { acquired: true, fd }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      const holder = readPid(pidfile)
      // CRITICAL race guard: an EEXIST with NO readable pid means a peer is
      // mid-create — it did openSync("wx") (file now exists, 0 bytes) but hasn't
      // stamped its pid yet. Reclaiming here would delete the peer's just-created
      // lock and let both processes spawn. Only a CONCRETE, confirmed-DEAD pid is
      // a genuinely stale pidfile (a real one always holds a numeric pid written
      // by writeFileSync). So: undefined/unreadable → back off, never unlink.
      if (holder === undefined) return { acquired: false }
      if (isAlive(holder)) return { acquired: false, holder }
      releaseLock(pidfile) // confirmed-dead pid → stale, reclaim and retry once
    }
  }
  return { acquired: false } // lost the reclaim race to another starter
}

// --- port probe -----------------------------------------------------------

// True iff something accepts a TCP connection on the port. This is the true
// "is the daemon up / down" signal — the graceful shutdown races on the port,
// and only one process can bind it.
export function isPortListening(port: number, host = "127.0.0.1", timeoutMs = 500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = connect({ port, host })
    const done = (up: boolean) => {
      sock.removeAllListeners()
      sock.destroy()
      resolvePromise(up)
    }
    sock.setTimeout(timeoutMs)
    sock.once("connect", () => done(true))
    sock.once("timeout", () => done(false))
    sock.once("error", () => done(false))
  })
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Poll until the port stops accepting connections, or the deadline lapses.
// Returns true if the port is free, false if it's still held at the deadline.
// One home for the "wait for the port to release" semantics that stop/restart
// both need — the port is the true "daemon is gone" signal.
async function waitForPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await isPortListening(port))) return true
    await sleep(100)
  }
  return !(await isPortListening(port))
}

// --- U3: lifecycle --------------------------------------------------------

export type StartResult =
  | { status: "started"; pid: number; logfile: string }
  | { status: "already-running"; pid: number }
  | { status: "port-busy-foreign"; port: number } // something else holds the port, no pidfile of ours
  | { status: "no-config"; envfile: string }
  | { status: "locked" } // lost a concurrent start race
  | { status: "spawn-exited"; logfile: string } // spawned but died before binding — see the log
  | { status: "spawn-failed"; error: string }

// `allowMissingEnv` lets tests (and any future flag) start without a
// .whoachart.env by supplying env directly; production requires the file so a
// bare `start` never launches a mis-configured daemon.
export async function startDaemon(
  paths: DaemonPaths,
  opts: { allowMissingEnv?: boolean; extraEnv?: Record<string, string> } = {},
): Promise<StartResult> {
  const existing = readPid(paths.pidfile)
  if (isAlive(existing)) return { status: "already-running", pid: existing! }

  // Something is on the port but we have no live pidfile → an externally
  // launched daemon (e.g. the raw recipe from another session). Report it
  // rather than spawning into a guaranteed bind failure.
  if (await isPortListening(paths.port)) return { status: "port-busy-foreign", port: paths.port }

  const { env: fileEnv, exists } = parseEnvFile(paths.envfile)
  if (!exists && !opts.allowMissingEnv) return { status: "no-config", envfile: paths.envfile }

  const lock = acquireLock(paths.pidfile)
  if (!lock.acquired) {
    return isAlive(lock.holder) ? { status: "already-running", pid: lock.holder! } : { status: "locked" }
  }

  // `spawned` is set once the child exists so the outer catch knows whether the
  // lock fd was already closed by the inner finally — avoids a double close and
  // guarantees the fd is released on the mkdir/openSync-throws path too.
  let spawned = false
  try {
    mkdirSync(dirname(paths.logfile), { recursive: true })
    const logFd = openSync(paths.logfile, "a")
    let childPid: number
    try {
      // detached + unref so the daemon survives the CLI process AND the calling
      // session (new process group). stdio → the log file. `bun run main.ts`
      // directly so child.pid is the port binder. We use node:child_process
      // rather than the repo's usual Bun.spawn because Bun.spawn has no
      // `detached`/new-session option — the whole point here is a process that
      // outlives its launcher, which needs detached+unref.
      const child = spawn("bun", ["run", paths.script], {
        cwd: paths.root,
        detached: true,
        env: { ...process.env, ...fileEnv, ...(opts.extraEnv ?? {}) },
        stdio: ["ignore", logFd, logFd],
      })
      if (!child.pid) {
        releaseLock(paths.pidfile)
        return { status: "spawn-failed", error: "no pid from spawn" }
      }
      spawned = true
      childPid = child.pid
      // Overwrite the placeholder-pid claim with the real daemon pid.
      writeFileSync(paths.pidfile, String(child.pid))
      child.unref()
    } finally {
      closeSync(logFd)
      closeSync(lock.fd)
    }
    // Confirm the daemon actually came up rather than reporting "started" off a
    // bare pid (it boots async and could die immediately — bad config, a port
    // grabbed in the gap). Wait a bounded window for EITHER the port to bind
    // (success) or the process to exit (spawn-exited). Neither within the window
    // → assume still-booting and report started with the pid.
    for (let i = 0; i < 30; i++) {
      if (await isPortListening(paths.port)) return { status: "started", pid: childPid, logfile: paths.logfile }
      if (!isAlive(childPid)) {
        releaseLock(paths.pidfile)
        return { status: "spawn-exited", logfile: paths.logfile }
      }
      await sleep(100)
    }
    return { status: "started", pid: childPid, logfile: paths.logfile }
  } catch (err) {
    // Release the lock fd only if the inner finally didn't already (i.e. we
    // threw before/at spawn, e.g. mkdirSync/openSync of the logfile).
    if (!spawned) {
      try {
        closeSync(lock.fd)
      } catch {
        /* fd may already be closed */
      }
    }
    releaseLock(paths.pidfile)
    return { status: "spawn-failed", error: String(err) }
  }
}

export type StopResult =
  | { status: "stopped"; pid: number; forced: boolean }
  | { status: "not-running" }
  // Couldn't stop it: EPERM (not ours to signal) or it survived SIGKILL. The
  // pidfile is KEPT so a retry can still find the daemon — we never delete our
  // only handle to a process we failed to kill.
  | { status: "could-not-stop"; pid: number; reason: "permission" | "survived-sigkill" }

// Graceful stop: SIGTERM (honoring the daemon's own ~3s shutdown grace), then
// wait for the PORT to free — the true "daemon is gone" signal. Keying success
// on the port rather than on pid-death deliberately dodges the pid-reuse hazard:
// if the daemon exits and the OS recycles its pid for an unrelated process
// during the grace, a pid-death wait would stall and then SIGKILL that innocent
// process. Escalate to SIGKILL only if the port is still held AND our original
// pid is still alive. Bounded throughout so a wedged daemon can't hang the
// caller — mirrors the SIGTERM→SIGKILL escalation in src/context.ts.
export async function stopDaemon(paths: DaemonPaths, graceMs = 5000): Promise<StopResult> {
  const pid = readPid(paths.pidfile)
  if (!isAlive(pid)) {
    releaseLock(paths.pidfile) // clear a stale pidfile if present
    return { status: "not-running" }
  }
  // ESRCH = raced to exit (fine, the port read will confirm). EPERM = not ours
  // to signal — we can't manage it, so keep the pidfile and say so rather than
  // falsely reporting stopped.
  try {
    process.kill(pid!, "SIGTERM")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return { status: "could-not-stop", pid: pid!, reason: "permission" }
  }
  if (await waitForPortFree(paths.port, graceMs)) {
    releaseLock(paths.pidfile)
    return { status: "stopped", pid: pid!, forced: false }
  }
  // Port still held after the grace. If OUR pid is already dead, the port is
  // someone else's now — our daemon is gone; don't SIGKILL a stranger.
  if (!isAlive(pid)) {
    releaseLock(paths.pidfile)
    return { status: "stopped", pid: pid!, forced: false }
  }
  try {
    process.kill(pid!, "SIGKILL")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return { status: "could-not-stop", pid: pid!, reason: "permission" }
  }
  // Ground truth: did the port actually free? (Not "did enough time pass?")
  if (await waitForPortFree(paths.port, 2000)) {
    releaseLock(paths.pidfile)
    return { status: "stopped", pid: pid!, forced: true }
  }
  // Survived SIGKILL (D-state, or the port is genuinely stuck) — keep the
  // pidfile and do NOT report a false success.
  return { status: "could-not-stop", pid: pid!, reason: "survived-sigkill" }
}

export type RestartResult = { stop: StopResult; start: StartResult }

export async function restartDaemon(
  paths: DaemonPaths,
  opts?: { allowMissingEnv?: boolean; extraEnv?: Record<string, string> },
): Promise<RestartResult> {
  const stop = await stopDaemon(paths)
  // Ensure the port is fully free before re-binding. If stop couldn't free it,
  // startDaemon will report port-busy-foreign — no need to special-case here.
  await waitForPortFree(paths.port, 2000)
  const start = await startDaemon(paths, opts)
  return { stop, start }
}

export interface DaemonStatus {
  running: boolean
  pid?: number
  port: number
  listening: boolean
  uptimeSec?: number
  head?: string
  gitState?: string // "up to date" | "ahead N" | "behind N" | "diverged" | "unknown"
  charts?: string[]
  reachable: boolean
}

// Assemble a status readout. Every external probe (git, HTTP, port, uptime) is
// individually guarded so one failure degrades that field to a placeholder
// instead of sinking the whole report.
export async function statusDaemon(paths: DaemonPaths): Promise<DaemonStatus> {
  const pid = readPid(paths.pidfile)
  const running = isAlive(pid)
  const listening = await isPortListening(paths.port)

  let uptimeSec: number | undefined
  if (running) {
    try {
      uptimeSec = Math.max(0, Math.round((Date.now() - statSync(paths.pidfile).mtimeMs) / 1000))
    } catch {
      /* pidfile vanished mid-status */
    }
  }

  const { head, gitState } = gitInfo(paths.root)

  let charts: string[] | undefined
  let reachable = false
  if (listening) {
    try {
      const res = await fetch(`http://localhost:${paths.port}/api/charts`, { signal: AbortSignal.timeout(1500) })
      const body = (await res.json()) as unknown
      // /api/charts shape is tolerated loosely — array of names, or {charts:[...]}.
      const names = Array.isArray(body) ? body : (body as { charts?: unknown }).charts
      if (Array.isArray(names)) charts = names.map((c) => (typeof c === "string" ? c : (c as { name?: string }).name ?? String(c)))
      reachable = true
    } catch {
      /* up but not answering /api/charts yet, or a foreign listener */
    }
  }

  return { running, pid, port: paths.port, listening, uptimeSec, head, gitState, charts, reachable }
}

// HEAD short-sha + how it relates to origin/main ("is it running latest?").
// Degrades to undefined/"unknown" when git or the upstream ref is unavailable.
function gitInfo(root: string): { head?: string; gitState?: string } {
  const git = (args: string[]): string | undefined => {
    try {
      // timeout so a corrupted/locked/NFS-backed .git can't hang `status` —
      // every other probe in statusDaemon is bounded, this must be too.
      return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim()
    } catch {
      return undefined
    }
  }
  const head = git(["rev-parse", "--short", "HEAD"])
  if (!head) return {}
  const ahead = git(["rev-list", "--count", "origin/main..HEAD"])
  const behind = git(["rev-list", "--count", "HEAD..origin/main"])
  if (ahead === undefined || behind === undefined) return { head, gitState: "unknown" }
  const a = Number(ahead)
  const b = Number(behind)
  let gitState: string
  if (a === 0 && b === 0) gitState = "up to date with origin/main"
  else if (a > 0 && b === 0) gitState = `ahead of origin/main by ${a}`
  else if (a === 0 && b > 0) gitState = `behind origin/main by ${b}`
  else gitState = `diverged from origin/main (+${a}/-${b})`
  return { head, gitState }
}

// Render a status object as a compact human block for the CLI.
export function formatStatus(s: DaemonStatus): string {
  if (!s.running && !s.listening) {
    const git = s.head ? `\n  checkout: ${s.head} (${s.gitState ?? "unknown"})` : ""
    return `whoachart daemon: stopped (port ${s.port})${git}`
  }
  const lines = [`whoachart daemon: running`]
  if (s.pid) lines.push(`  pid:      ${s.pid}`)
  lines.push(`  port:     ${s.port}${s.listening ? "" : " (pid alive but port not listening yet)"}`)
  if (s.uptimeSec !== undefined) lines.push(`  uptime:   ${formatUptime(s.uptimeSec)}`)
  if (s.head) lines.push(`  checkout: ${s.head} (${s.gitState ?? "unknown"})`)
  if (s.charts) lines.push(`  charts:   ${s.charts.length} (${s.charts.join(", ") || "none"})`)
  else if (s.listening && !s.reachable) lines.push(`  charts:   (daemon not answering /api/charts — foreign listener?)`)
  return lines.join("\n")
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m ${s}s`
  return `${s}s`
}

// --- systemd guard --------------------------------------------------------

// Report `systemctl is-active <unit>` ("active" | "activating" | "inactive" |
// "failed" | "unknown"). is-active exits non-zero for anything but active, and
// execFileSync throws on non-zero — but the state is still on stdout, so read it
// from the error too. Returns "unknown" when systemctl is absent (non-systemd
// box), which the caller treats as "not managed".
function systemdUnitState(unit: string): string {
  try {
    return execFileSync("systemctl", ["is-active", unit], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim()
  } catch (err) {
    const out = (err as { stdout?: Buffer | string }).stdout
    return (out ? out.toString().trim() : "") || "unknown"
  }
}

// If a systemd unit is actively managing a whoachart daemon on this box, return
// its name. The CLI's process-management verbs then refuse rather than spawn a
// competitor that a `Restart=always` supervisor would crash-loop against (the
// exact failure this guards). Conventional unit names only; a box without such a
// unit (or without systemd) returns null and the CLI manages the daemon itself.
export function systemdManagedUnit(): string | null {
  for (const unit of ["whoachart-daemon.service", "whoachart.service"]) {
    const state = systemdUnitState(unit)
    if (state === "active" || state === "activating") return unit
  }
  return null
}

// --- CLI entrypoint -------------------------------------------------------

// One place that turns a StartResult into human text + exit code, so `start`
// and `restart`'s failure branch give the SAME actionable message (e.g. the
// "copy the example" hint on no-config) instead of restart printing a bare
// discriminant. Returns [message, isError].
export function describeStartResult(r: StartResult): [string, boolean] {
  switch (r.status) {
    case "started":
      return [`started (pid ${r.pid}), logging to ${r.logfile}`, false]
    case "already-running":
      return [`already running (pid ${r.pid})`, false]
    case "port-busy-foreign":
      return [`port ${r.port} is already in use by a daemon this command didn't start — stop it first (or it's a foreign launcher)`, true]
    case "no-config":
      return [`no ${r.envfile} found — copy .whoachart.env.example to .whoachart.env and edit it`, true]
    case "locked":
      return [`another 'daemon start' is racing right now — try again`, true]
    case "spawn-exited":
      return [`daemon exited right after launch — check the log: ${r.logfile}`, true]
    case "spawn-failed":
      return [`failed to start daemon: ${r.error}`, true]
  }
}

function describeStopResult(r: StopResult): [string, boolean] {
  switch (r.status) {
    case "not-running":
      return [`not running`, false]
    case "stopped":
      return [`stopped (pid ${r.pid})${r.forced ? " — forced with SIGKILL" : ""}`, false]
    case "could-not-stop":
      return [
        r.reason === "permission"
          ? `could not stop pid ${r.pid} — not permitted to signal it (foreign owner?)`
          : `could not stop pid ${r.pid} — it survived SIGKILL; the pidfile was kept`,
        true,
      ]
  }
}

// Dispatch a `whoachart daemon <action>` invocation. Returns a process exit
// code; the caller (cli.ts) does the exiting. Prints human output by default,
// or a JSON object of the structured result when `json` is set — parity with
// every other whoachart CLI command (JSON in, JSON out) so an agent supervisor
// can drive lifecycle without scraping formatted prose. `paths` is injectable
// for tests; production uses the repo-root defaults.
export async function runDaemonCommand(
  action: string | undefined,
  port: number,
  opts: { json?: boolean; force?: boolean; paths?: DaemonPaths; systemdUnit?: () => string | null } = {},
): Promise<number> {
  const paths = opts.paths ?? defaultPaths(port)
  const json = opts.json ?? false

  // Refuse to MANAGE (start/stop/restart) a systemd-supervised daemon — the CLI
  // would spawn a competitor the supervisor crash-loops against. `status` is
  // read-only and always allowed. `--force` overrides (e.g. after disabling the
  // unit). The check is injectable for tests.
  if (action === "start" || action === "stop" || action === "restart") {
    const unit = (opts.systemdUnit ?? systemdManagedUnit)()
    if (unit && !opts.force) {
      const name = unit.replace(/\.service$/, "")
      console.error(
        `whoachart daemon on this box is managed by systemd (${unit}) — use 'sudo systemctl ${action} ${name}' instead. ` +
          `Running 'whoachart daemon ${action}' would spawn a competing daemon that systemd crash-loops against. Pass --force to override.`,
      )
      return 1
    }
  }

  switch (action) {
    case "start": {
      const r = await startDaemon(paths)
      if (json) {
        console.log(JSON.stringify(r))
        return r.status === "started" || r.status === "already-running" ? 0 : 1
      }
      const [msg, isErr] = describeStartResult(r)
      ;(isErr ? console.error : console.log)(`whoachart daemon ${msg}`)
      return isErr ? 1 : 0
    }
    case "stop": {
      const r = await stopDaemon(paths)
      if (json) {
        console.log(JSON.stringify(r))
        return r.status === "could-not-stop" ? 1 : 0
      }
      const [msg, isErr] = describeStopResult(r)
      ;(isErr ? console.error : console.log)(`whoachart daemon ${msg}`)
      return isErr ? 1 : 0
    }
    case "restart": {
      const r = await restartDaemon(paths)
      if (json) {
        console.log(JSON.stringify(r))
        return r.start.status === "started" ? 0 : 1
      }
      const stopMsg = r.stop.status === "not-running" ? "was not running" : `stopped pid ${"pid" in r.stop ? r.stop.pid : "?"}`
      const [startMsg, startErr] = describeStartResult(r.start)
      if (!startErr) {
        console.log(`whoachart daemon restarted (${stopMsg}; ${startMsg})`)
        return 0
      }
      console.error(`whoachart daemon restart: ${stopMsg}, but start ${startMsg}`)
      return 1
    }
    case "status": {
      const s = await statusDaemon(paths)
      console.log(json ? JSON.stringify(s) : formatStatus(s))
      return 0
    }
    default:
      console.log("usage: whoachart daemon <start|stop|restart|status> [--port N] [--json] [--force]")
      return action ? 1 : 0
  }
}
