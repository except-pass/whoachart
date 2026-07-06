import { test, expect } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { existsSync, closeSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  parseEnvFile,
  isAlive,
  readPid,
  acquireLock,
  releaseLock,
  isPortListening,
  defaultPaths,
  startDaemon,
  stopDaemon,
  statusDaemon,
} from "../src/daemonctl"

// A pid that is guaranteed dead: spawn a trivial process, let it exit and be
// reaped, then reuse its (now-freed) pid. Avoids guessing an "implausible" pid
// that might actually be alive.
function deadPid(): number {
  const r = spawnSync("true")
  return r.pid!
}

async function tmp(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

// --- U1: parseEnvFile -----------------------------------------------------

test("parseEnvFile reads KEY=VALUE pairs", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, "A=1\nB=two\n")
  expect(parseEnvFile(f).env).toEqual({ A: "1", B: "two" })
  await rm(dir, { recursive: true, force: true })
})

test("parseEnvFile ignores comments and blank lines", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, "# a comment\n\nA=1\n   # indented comment\nB=2\n")
  expect(parseEnvFile(f).env).toEqual({ A: "1", B: "2" })
  await rm(dir, { recursive: true, force: true })
})

test("parseEnvFile trims whitespace around key and value", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, "  A = 1 \n")
  expect(parseEnvFile(f).env).toEqual({ A: "1" })
  await rm(dir, { recursive: true, force: true })
})

test("parseEnvFile strips one surrounding quote pair, keeps inner content", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, `A="x y"\nB='p q'\nC="he said \\"hi\\""\n`)
  const { env } = parseEnvFile(f)
  expect(env.A).toBe("x y")
  expect(env.B).toBe("p q")
  expect(env.C).toBe('he said \\"hi\\"') // inner quotes preserved
  await rm(dir, { recursive: true, force: true })
})

test("parseEnvFile splits on the first '=' only", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, "URL=http://h:5330?a=b\n")
  expect(parseEnvFile(f).env.URL).toBe("http://h:5330?a=b")
  await rm(dir, { recursive: true, force: true })
})

test("parseEnvFile returns empty for an absent file (no throw)", () => {
  expect(parseEnvFile("/no/such/.whoachart.env")).toEqual({ env: {}, warnings: [] })
})

test("parseEnvFile skips malformed lines and reports them as warnings", async () => {
  const dir = await tmp("wc-env-")
  const f = join(dir, ".whoachart.env")
  await writeFile(f, "A=1\nNOEQUALS\nB=2\n")
  const { env, warnings } = parseEnvFile(f)
  expect(env).toEqual({ A: "1", B: "2" })
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain("NOEQUALS")
  await rm(dir, { recursive: true, force: true })
})

// --- U2: liveness + lock --------------------------------------------------

test("isAlive is true for our own pid and false for a reaped one", () => {
  expect(isAlive(process.pid)).toBe(true)
  expect(isAlive(deadPid())).toBe(false)
  expect(isAlive(undefined)).toBe(false)
  expect(isAlive(0)).toBe(false)
})

test("readPid returns undefined for absent or garbage files", async () => {
  const dir = await tmp("wc-pid-")
  expect(readPid(join(dir, "nope.pid"))).toBeUndefined()
  await writeFile(join(dir, "garbage.pid"), "not-a-number")
  expect(readPid(join(dir, "garbage.pid"))).toBeUndefined()
  await writeFile(join(dir, "good.pid"), "1234")
  expect(readPid(join(dir, "good.pid"))).toBe(1234)
  await rm(dir, { recursive: true, force: true })
})

test("acquireLock: fresh acquire writes our pid and returns an fd", async () => {
  const dir = await tmp("wc-lock-")
  const pidfile = join(dir, "daemon.pid")
  const r = acquireLock(pidfile)
  expect(r.acquired).toBe(true)
  if (r.acquired) closeSync(r.fd)
  expect(readPid(pidfile)).toBe(process.pid) // placeholder claim
  await rm(dir, { recursive: true, force: true })
})

test("acquireLock: a live holder blocks the lock", async () => {
  const dir = await tmp("wc-lock-")
  const pidfile = join(dir, "daemon.pid")
  writeFileSync(pidfile, String(process.pid)) // an alive holder
  const r = acquireLock(pidfile)
  expect(r.acquired).toBe(false)
  if (!r.acquired) expect(r.holder).toBe(process.pid)
  expect(readPid(pidfile)).toBe(process.pid) // untouched
  await rm(dir, { recursive: true, force: true })
})

test("acquireLock: a stale pidfile is reclaimed", async () => {
  const dir = await tmp("wc-lock-")
  const pidfile = join(dir, "daemon.pid")
  writeFileSync(pidfile, String(deadPid())) // dead holder
  const r = acquireLock(pidfile)
  expect(r.acquired).toBe(true)
  if (r.acquired) closeSync(r.fd)
  await rm(dir, { recursive: true, force: true })
})

test("releaseLock unlinks and is idempotent", async () => {
  const dir = await tmp("wc-lock-")
  const pidfile = join(dir, "daemon.pid")
  writeFileSync(pidfile, "123")
  releaseLock(pidfile)
  expect(existsSync(pidfile)).toBe(false)
  releaseLock(pidfile) // second call must not throw
  await rm(dir, { recursive: true, force: true })
})

// --- U3: lifecycle --------------------------------------------------------

test("startDaemon refuses without a .whoachart.env", async () => {
  const dir = await tmp("wc-life-")
  const paths = defaultPaths(59991, dir)
  const r = await startDaemon(paths)
  expect(r.status).toBe("no-config")
  await rm(dir, { recursive: true, force: true })
})

test("stopDaemon reports not-running when nothing is up", async () => {
  const dir = await tmp("wc-life-")
  const r = await stopDaemon(defaultPaths(59992, dir))
  expect(r.status).toBe("not-running")
  await rm(dir, { recursive: true, force: true })
})

// Full lifecycle against a REAL daemon on an ephemeral port. The daemon
// tolerates Tinstar being down (TINSTAR_URL points at a dead port), so no live
// Tinstar is needed. Proves R1 (detached launch), R2 (already-running guard),
// R4 (graceful stop frees the port), R6 (status readout).
test("startDaemon → statusDaemon(running) → stopDaemon(port frees)", async () => {
  const dir = await tmp("wc-life-")
  // A minimal source→end chart so the daemon has something to serve.
  const chartDir = join(dir, "charts")
  await writeFile(
    join(await mkdirp(chartDir), "t.yaml"),
    "name: t\nnodes:\n  - id: s\n    type: source\n    config: { trigger: api }\n  - id: e\n    type: end\n    config: { outcome: success }\nedges:\n  - { from: s, to: e }\n",
  )
  const port = await freePort()
  const paths = defaultPaths(port, dir)
  // The daemon reads its launch env from .whoachart.env (absolute chart dir so
  // it resolves regardless of cwd; dead Tinstar so nothing external is touched).
  await writeFile(
    paths.envfile,
    `WHOACHART_CHARTS=${chartDir}\nWHOACHART_PORT=${port}\nWHOACHART_STORE=${join(dir, "store")}\nTINSTAR_URL=http://localhost:1\n`,
  )

  try {
    const started = await startDaemon(paths)
    expect(started.status).toBe("started")
    if (started.status !== "started") return
    expect(isAlive(started.pid)).toBe(true)
    expect(readPid(paths.pidfile)).toBe(started.pid)

    // Poll until the daemon answers /api/charts (boot takes ~1s).
    let s = await statusDaemon(paths)
    for (let i = 0; i < 80 && !s.reachable; i++) {
      await new Promise((r) => setTimeout(r, 100))
      s = await statusDaemon(paths)
    }
    expect(s.running).toBe(true)
    expect(s.listening).toBe(true)
    expect(s.pid).toBe(started.pid)
    expect(s.charts).toContain("t")

    // A second start must not launch a duplicate.
    const again = await startDaemon(paths)
    expect(again.status).toBe("already-running")
    if (again.status === "already-running") expect(again.pid).toBe(started.pid)

    const stopped = await stopDaemon(paths)
    expect(stopped.status).toBe("stopped")
    expect(await isPortListening(port)).toBe(false)
    expect(existsSync(paths.pidfile)).toBe(false)

    const after = await statusDaemon(paths)
    expect(after.running).toBe(false)
  } finally {
    // Belt-and-suspenders: never leak a daemon even if an assertion threw.
    await stopDaemon(paths).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

// Grab an ephemeral free port by binding to 0 and releasing it.
async function freePort(): Promise<number> {
  const srv = Bun.serve({ port: 0, fetch: () => new Response("ok") })
  const p = srv.port ?? 0
  srv.stop(true)
  return p
}

async function mkdirp(path: string): Promise<string> {
  const { mkdir } = await import("node:fs/promises")
  await mkdir(path, { recursive: true })
  return path
}
