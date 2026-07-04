// tests/runSupervisor.test.ts — doorbell/heartbeat/retro/reaper mechanics of
// the per-run background supervisor (src/runSupervisor.ts). Drives a real
// Daemon/Engine over inline charts with FakeLauncher capturing prompt
// deliveries and FakeClock driving the heartbeat/reaper timers. The lifecycle
// basics (spawn on 0→1, teardown, 409 reclaim) live in tests/supervisor.test.ts.
import { test, expect } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtemp, writeFile, mkdir } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { clearRegistry } from "../src/registry"
import { registerBuiltins } from "../src/nodeTypes"
import { FakeCanvas, FakeLauncher, FakeClock } from "./fakes"
import { waitFor } from "./poll"

const HB_MS = 5_000 // heartbeat: 5s below
const REAPER_MS = 15 * 60_000

// One agent gate, one human-free path to end — signal "ok" drains it.
const GATE_CHART = (extra = "") => `
name: gated
supervisor:
  brief: watch
  heartbeat: 5s
${extra}
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: route
    type: human
    decider: agent
    config: {}
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: route }
  - { from: route, to: done, name: ok }
`

// Straight-through: drains by itself the moment the marble lands.
const AUTO_CHART = (supExtra = "") => `
name: auto
supervisor:
  brief: watch
${supExtra}
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: done }
`

interface Rig { daemon: Daemon; launcher: FakeLauncher; clock: FakeClock }
async function rig(chartYaml: string, fileName: string): Promise<Rig> {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-rsup-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, fileName), chartYaml)
  const launcher = new FakeLauncher()
  const clock = new FakeClock()
  const daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher, clock })
  await daemon.start()
  return { daemon, launcher, clock }
}

const doorbells = (l: FakeLauncher) => l.prompts.filter((p) => p.text.includes('"whoachart":"doorbell"'))
const heartbeats = (l: FakeLauncher) => l.prompts.filter((p) => p.text.startsWith("Heartbeat:"))
const retros = (l: FakeLauncher) => l.prompts.filter((p) => p.text.startsWith("RETRO:"))

test("blocked at an agent gate rings one doorbell carrying the decider; traverse stays silent by default", async () => {
  const { daemon, launcher } = await rig(GATE_CHART(), "gated.yaml")
  await daemon.submit("gated", { start: "scan" })
  const bell = await waitFor(async () => doorbells(launcher).find((p) => p.text.includes('"event":"blocked"')) ?? null)
  expect(bell.text).toContain('"node":"route"')
  expect(bell.text).toContain('"decider":"agent"')
  // The marble traversed scan→route on the way to the gate; the default filter
  // (blocked, failed) must not have rung for it.
  expect(doorbells(launcher).filter((p) => p.text.includes('"event":"traverse"'))).toHaveLength(0)
})

test("events: [traverse] widens the doorbell filter", async () => {
  const { daemon, launcher } = await rig(AUTO_CHART(`  events: [traverse]`), "auto.yaml")
  await daemon.submit("auto", { start: "scan" })
  const bell = await waitFor(async () => doorbells(launcher).find((p) => p.text.includes('"event":"traverse"')) ?? null)
  expect(bell.text).toContain('"whoachart":"doorbell"')
})

test("doorbell delivery failures are dropped without wedging anything; later prompts still deliver", async () => {
  const { daemon, launcher } = await rig(GATE_CHART(), "gated.yaml")
  launcher.promptFailures = 99 // every attempt for the blocked doorbell fails
  const m = await daemon.submit("gated", { start: "scan" })
  await waitFor(async () => launcher.spawned.length ? true : null)
  // Let the doorbell exhaust its attempts, then heal the launcher.
  await waitFor(async () => (launcher.promptFailures < 99 ? true : null))
  await new Promise((r) => setTimeout(r, 50))
  launcher.promptFailures = 0
  expect(doorbells(launcher)).toHaveLength(0) // dropped, not delivered late
  // The engine was never disturbed: the gate still answers a signal and the
  // retro (a later prompt through the same pipeline) delivers fine.
  await daemon.signal("gated", m.id, { next: "ok" })
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("RETRO:")
})

test("heartbeat ticks while the run is live and stops at drain; the retro rides the same queue exactly once", async () => {
  const { daemon, launcher, clock } = await rig(GATE_CHART(), "gated.yaml")
  const m = await daemon.submit("gated", { start: "scan" })
  await waitFor(async () => (launcher.spawned.length ? true : null))
  // FakeClock fires each timer at most once per advance — call k times.
  clock.advance(HB_MS); await Bun.sleep(10)
  clock.advance(HB_MS); await Bun.sleep(10)
  clock.advance(HB_MS); await Bun.sleep(10)
  expect(heartbeats(launcher)).toHaveLength(3)
  await daemon.signal("gated", m.id, { next: "ok" })
  await waitFor(async () => (retros(launcher).length ? true : null))
  const after = heartbeats(launcher).length
  clock.advance(HB_MS); await Bun.sleep(10)
  clock.advance(HB_MS); await Bun.sleep(10)
  expect(heartbeats(launcher)).toHaveLength(after) // silence after drain
  expect(retros(launcher)).toHaveLength(1) // exactly one retro
})

test("heartbeat: off sends zero heartbeats", async () => {
  const { daemon, launcher, clock } = await rig(GATE_CHART().replace("heartbeat: 5s", "heartbeat: off"), "gated.yaml")
  await daemon.submit("gated", { start: "scan" })
  await waitFor(async () => (launcher.spawned.length ? true : null))
  clock.advance(REAPER_MS); await Bun.sleep(10)
  expect(heartbeats(launcher)).toHaveLength(0)
})

test("drain sends the retro and the reaper deletes a lingering session after the grace", async () => {
  const { daemon, launcher, clock } = await rig(AUTO_CHART(), "auto.yaml")
  await daemon.submit("auto", { start: "scan" })
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("run report")
  // improve defaults to propose: the retro must instruct proposing but NOT applying.
  expect(retro.text).toContain("/proposal")
  expect(retro.text).toContain("do NOT try to apply")
  const session = launcher.spawned[0].name
  expect(launcher.deleted).not.toContain(session)
  clock.advance(REAPER_MS); await Bun.sleep(10)
  expect(launcher.deleted).toContain(session) // reaped
})

test("improve: auto retro instructs apply and names the 409 fallbacks", async () => {
  const { daemon, launcher } = await rig(AUTO_CHART(`  improve: auto`), "auto.yaml")
  await daemon.submit("auto", { start: "scan" })
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("/proposal/apply")
  expect(retro.text).toContain("proposal_stale")
})

test("an all-marbles-failed run still drains and gets its retro", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-fail-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  // `false` exits 1 → the marble fails at work.
  await writeFile(join(chartsDir, "flaky.yaml"), `
name: flaky
supervisor:
  brief: watch
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: work
    type: shell
    config: { on_enter: "false" }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: work }
  - { from: work, to: done }
`)
  const launcher = new FakeLauncher()
  const daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher, clock: new FakeClock() })
  await daemon.start()
  await daemon.submit("flaky", { start: "scan" })
  // The failing marble was the LAST live one, so the drain (status persist)
  // lands before the failed hook event — the doorbell is suppressed as
  // post-drain noise and the retro carries the failure instead.
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("RETRO:")
  expect(doorbells(launcher)).toHaveLength(0)
})

test("a marble failing MID-run (others still live) rings a failed doorbell", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-midfail-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  // Two lanes off separate sources: `hold` parks a marble at a gate (keeps the
  // run live) while `scan` fails fast.
  await writeFile(join(chartsDir, "twolane.yaml"), `
name: twolane
supervisor:
  brief: watch
nodes:
  - id: hold
    type: source
    config: { trigger: api }
  - id: gate
    type: human
    decider: agent
    config: {}
  - id: scan
    type: source
    config: { trigger: api }
  - id: work
    type: shell
    config: { on_enter: "false" }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: hold, to: gate }
  - { from: gate, to: done, name: ok }
  - { from: scan, to: work }
  - { from: work, to: done }
`)
  const launcher = new FakeLauncher()
  const daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher, clock: new FakeClock() })
  await daemon.start()
  await daemon.submit("twolane", { start: "hold" }) // parks at the gate — run stays live
  await daemon.submit("twolane", { start: "scan" }) // fails at work
  const bell = await waitFor(async () => doorbells(launcher).find((p) => p.text.includes('"event":"failed"')) ?? null)
  expect(bell.text).toContain('"node":"work"')
  expect(retros(launcher)).toHaveLength(0) // gate marble still live — no drain yet
})

test("a supervised chart that never sees a marble stays completely silent", async () => {
  const { launcher, clock } = await rig(GATE_CHART(), "gated.yaml")
  clock.advance(REAPER_MS); await Bun.sleep(20)
  expect(launcher.spawned).toHaveLength(0)
  expect(launcher.prompts).toHaveLength(0)
})

test("run N's reaper still fires when run N+1 starts inside the grace — and leaves N+1 alone", async () => {
  const { daemon, launcher, clock } = await rig(AUTO_CHART(), "auto.yaml")
  await daemon.submit("auto", { start: "scan" })
  await waitFor(async () => (retros(launcher).length === 1 ? true : null))
  const first = launcher.spawned[0].name
  // Second run starts inside run 1's reaper grace.
  await Bun.sleep(5) // ensure a distinct createdAt ms → distinct runId
  await daemon.submit("auto", { start: "scan" })
  await waitFor(async () => (launcher.spawned.length === 2 ? true : null))
  const second = launcher.spawned[1].name
  expect(second).not.toBe(first)
  clock.advance(REAPER_MS); await Bun.sleep(10)
  expect(launcher.deleted).toContain(first) // old session reaped despite the newer epoch
  expect(launcher.deleted).not.toContain(second)
  expect(launcher.stopped).not.toContain(second)
})

test("chart delete between drain and reaper cancels the reaper (dispose owns cleanup)", async () => {
  const { daemon, launcher, clock } = await rig(AUTO_CHART(), "auto.yaml")
  await daemon.submit("auto", { start: "scan" })
  await waitFor(async () => (retros(launcher).length ? true : null))
  const session = launcher.spawned[0].name
  await daemon.deleteChart("auto", { force: true })
  await waitFor(async () => (launcher.stopped.includes(session) ? true : null))
  clock.advance(REAPER_MS); await Bun.sleep(10)
  expect(launcher.deleted).not.toContain(session) // reaper no-oped; stop already handled it
})

test("drained-while-spawning still delivers the retro (fast-failing runs need it most)", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-fastfail-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "auto.yaml"), AUTO_CHART())
  // Gate the spawn so the run drains BEFORE the session exists.
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const prompts: { session: string; text: string }[] = []
  const launch = {
    async spawnSession(o: { name: string }) { await gate; return { name: o.name } },
    async stopSession(_n: string) {},
    async deleteSession(_n: string) {},
    async enterPrompt(session: string, text: string) { prompts.push({ session, text }); return true },
  }
  const daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher: launch, clock: new FakeClock() })
  await daemon.start()
  const m = await daemon.submit("auto", { start: "scan" })
  await waitFor(async () => ((await daemon.marble("auto", m.id))?.status === "done" ? true : null)) // drained pre-spawn
  release()
  const retro = await waitFor(async () => prompts.find((p) => p.text.startsWith("RETRO:")) ?? null)
  expect(retro.text).toContain("RETRO:")
})

test("retro delivery retries through transient failures and lands exactly once", async () => {
  const { daemon, launcher } = await rig(AUTO_CHART(), "auto.yaml")
  await waitFor(async () => true) // daemon settled
  launcher.promptFailures = 2 // first two attempts fail; third succeeds
  await daemon.submit("auto", { start: "scan" })
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("RETRO:")
  expect(retros(launcher)).toHaveLength(1)
})

test("a marble that exits during resume() neither double-spawns nor loses the drain", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-resume-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "auto.yaml"), AUTO_CHART())
  const storeDir = join(root, "store")
  // Pre-seed the store with a QUEUED marble sitting on the source: boot
  // recovery sees live=1 (spawn) and resume() then runs it to completion
  // (drain) — the seed-before-resume ordering under test.
  const marbleDir = join(storeDir, "auto"); await mkdir(marbleDir, { recursive: true })
  const t = new Date().toISOString()
  await writeFile(join(marbleDir, "seed0001.json"), JSON.stringify({
    id: "seed0001", chart: "auto", node: "scan", context: {},
    history: ["scan"], trail: [{ node: "scan", enteredAt: t }],
    status: "queued", createdAt: t, updatedAt: t,
  }))
  const launcher = new FakeLauncher()
  const daemon = new Daemon({ chartsDir, storeDir, client: new FakeCanvas(), launcher, clock: new FakeClock() })
  await daemon.start()
  const retro = await waitFor(async () => retros(launcher)[0] ?? null)
  expect(retro.text).toContain("RETRO:")
  expect(launcher.spawned).toHaveLength(1) // no double-spawn from seed + onChange
  expect(launcher.spawned[0].prompt).toContain("the daemon restarted mid-run")
})

test("disposeRunSupervisors stops live run sessions (graceful-shutdown seam)", async () => {
  const { daemon, launcher } = await rig(GATE_CHART(), "gated.yaml")
  await daemon.submit("gated", { start: "scan" })
  const sup = await waitFor(async () => launcher.spawned[0] ?? null)
  await daemon.disposeRunSupervisors()
  expect(launcher.stopped).toContain(sup.name)
})
