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
import { DEFAULT_PORT } from "./cli"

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
export function parseEnvFile(path: string): { env: Record<string, string>; warnings: string[] } {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return { env: {}, warnings: [] } // absent file — caller decides if that's an error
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
  return { env, warnings }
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
      if (isAlive(holder)) return { acquired: false, holder }
      releaseLock(pidfile) // stale — reclaim and retry once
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

// --- U3: lifecycle --------------------------------------------------------

export type StartResult =
  | { status: "started"; pid: number; logfile: string }
  | { status: "already-running"; pid: number }
  | { status: "port-busy-foreign"; port: number } // something else holds the port, no pidfile of ours
  | { status: "no-config"; envfile: string }
  | { status: "locked" } // lost a concurrent start race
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

  const { env: fileEnv } = parseEnvFile(paths.envfile)
  const haveEnvFile = Object.keys(fileEnv).length > 0 || existsQuiet(paths.envfile)
  if (!haveEnvFile && !opts.allowMissingEnv) return { status: "no-config", envfile: paths.envfile }

  const lock = acquireLock(paths.pidfile)
  if (!lock.acquired) {
    return isAlive(lock.holder) ? { status: "already-running", pid: lock.holder! } : { status: "locked" }
  }

  try {
    mkdirSync(dirname(paths.logfile), { recursive: true })
    const logFd = openSync(paths.logfile, "a")
    try {
      // detached + unref so the daemon survives the CLI process AND the calling
      // session (new process group). stdio → the log file. `bun run main.ts`
      // directly so child.pid is the port binder.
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
      // Overwrite the placeholder-pid claim with the real daemon pid.
      writeFileSync(paths.pidfile, String(child.pid))
      child.unref()
      return { status: "started", pid: child.pid, logfile: paths.logfile }
    } finally {
      closeSync(logFd)
      closeSync(lock.fd)
    }
  } catch (err) {
    releaseLock(paths.pidfile)
    return { status: "spawn-failed", error: String(err) }
  }
}

function existsQuiet(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

export type StopResult =
  | { status: "stopped"; pid: number; forced: boolean }
  | { status: "not-running" }

// Graceful stop: SIGTERM (honoring the daemon's own ~3s shutdown grace), poll
// the PORT until free (the real liveness signal), escalate to SIGKILL only if
// it won't die, then remove the pidfile. Bounded so a wedged daemon can't hang
// the caller — mirrors the SIGTERM→SIGKILL escalation in src/context.ts.
export async function stopDaemon(paths: DaemonPaths, graceMs = 5000): Promise<StopResult> {
  const pid = readPid(paths.pidfile)
  if (!isAlive(pid)) {
    releaseLock(paths.pidfile) // clear a stale pidfile if present
    return { status: "not-running" }
  }
  try {
    process.kill(pid!, "SIGTERM")
  } catch {
    /* raced to exit between readPid and here */
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!isAlive(pid) && !(await isPortListening(paths.port))) {
      releaseLock(paths.pidfile)
      return { status: "stopped", pid: pid!, forced: false }
    }
    await sleep(100)
  }
  // Wouldn't die on SIGTERM — force it.
  try {
    process.kill(pid!, "SIGKILL")
  } catch {
    /* already gone */
  }
  // Give the port a moment to release after SIGKILL.
  for (let i = 0; i < 20 && (await isPortListening(paths.port)); i++) await sleep(100)
  releaseLock(paths.pidfile)
  return { status: "stopped", pid: pid!, forced: true }
}

export type RestartResult = { stop: StopResult; start: StartResult }

export async function restartDaemon(
  paths: DaemonPaths,
  opts?: { allowMissingEnv?: boolean; extraEnv?: Record<string, string> },
): Promise<RestartResult> {
  const stop = await stopDaemon(paths)
  // Ensure the port is fully free before re-binding (stop already waited, but a
  // foreign holder or slow release could linger).
  for (let i = 0; i < 20 && (await isPortListening(paths.port)); i++) await sleep(100)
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
      return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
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

// --- CLI entrypoint -------------------------------------------------------

// Dispatch a `whoachart daemon <action>` invocation. Returns a process exit
// code; the caller (cli.ts) does the exiting. Prints human output directly.
export async function runDaemonCommand(action: string | undefined, port: number): Promise<number> {
  const paths = defaultPaths(port)
  switch (action) {
    case "start": {
      const r = await startDaemon(paths)
      switch (r.status) {
        case "started":
          console.log(`whoachart daemon started (pid ${r.pid}), logging to ${r.logfile}`)
          return 0
        case "already-running":
          console.log(`whoachart daemon already running (pid ${r.pid})`)
          return 0
        case "port-busy-foreign":
          console.error(`port ${r.port} is already in use by a daemon this command didn't start — stop it first (or it's a foreign launcher)`)
          return 1
        case "no-config":
          console.error(`no ${r.envfile} found — copy .whoachart.env.example to .whoachart.env and edit it`)
          return 1
        case "locked":
          console.error(`another 'daemon start' is racing right now — try again`)
          return 1
        case "spawn-failed":
          console.error(`failed to start daemon: ${r.error}`)
          return 1
      }
      return 1
    }
    case "stop": {
      const r = await stopDaemon(paths)
      if (r.status === "not-running") {
        console.log("whoachart daemon not running")
        return 0
      }
      console.log(`whoachart daemon stopped (pid ${r.pid})${r.forced ? " — forced with SIGKILL" : ""}`)
      return 0
    }
    case "restart": {
      const r = await restartDaemon(paths)
      const stopMsg = r.stop.status === "not-running" ? "was not running" : `stopped pid ${r.stop.pid}`
      if (r.start.status === "started") {
        console.log(`whoachart daemon restarted (${stopMsg}; new pid ${r.start.pid})`)
        return 0
      }
      // Reuse the start branch's messaging for the failure detail.
      console.error(`restart: ${stopMsg}, but start reported '${r.start.status}'`)
      return 1
    }
    case "status": {
      console.log(formatStatus(await statusDaemon(paths)))
      return 0
    }
    default:
      console.log("usage: whoachart daemon <start|stop|restart|status> [--port N]")
      return action ? 1 : 0
  }
}
