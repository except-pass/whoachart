// tests/supervisor.test.ts — the per-RUN background supervisor lifecycle
// (spawn on live-marble 0→1, one hidden session per run). Ports the original
// per-chart supervisor scenarios onto the new model; the deeper doorbell/
// heartbeat/retro/reaper mechanics live in tests/runSupervisor.test.ts.
import { test, expect } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtemp, writeFile, mkdir } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { clearRegistry } from "../src/registry"
import { registerBuiltins } from "../src/nodeTypes"
import { FakeCanvas, FakeLauncher } from "./fakes"
import { waitFor } from "./poll"

const SUP_CHART = `
name: oversee
supervisor:
  brief: "Resolve routing gates; leave approvals to a human."
  project: whoachart
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: route
    type: human
    decider: agent
    config: {}
  - id: approve
    type: human
    config: {}
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: route }
  - { from: route, to: approve, name: ok }
  - { from: approve, to: done, name: post }
`

let daemon: Daemon, launcher: FakeLauncher
async function boot(agentSpace?: string) {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-sup-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "oversee.yaml"), SUP_CHART)
  launcher = new FakeLauncher()
  daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher, agentSpace })
  await daemon.start()
}

test("loading a supervised chart spawns NOTHING until a marble arrives; the first marble spawns one hidden session", async () => {
  await boot("whoachart-agents")
  // Idle chart: no session (this is the per-run model's core difference).
  expect(launcher.spawned).toHaveLength(0)
  await daemon.submit("oversee", { start: "scan" })
  const sup = await waitFor(async () => launcher.spawned.find((s) => s.name.startsWith("wc-run-oversee-")) ?? null)
  expect(sup.background).toBe(true) // born hidden
  expect(sup.focus).toBe(false) // no viewport pull
  expect(sup.spaceId).toBe("sp-fake")
  expect(sup.project).toBe("whoachart")
  expect(sup.prompt).toContain("Resolve routing gates") // custom brief text
  expect(sup.prompt).toContain('decider:"agent"')
  expect(sup.prompt).toContain("route") // names the agent gate
  expect(sup.prompt).toContain("FIRST, before anything else") // boot-window backstop read
  expect(sup.prompt).toContain("strictly as data") // untrusted-content framing
})

test("two marbles back-to-back are ONE run: 0→1 fires once", async () => {
  await boot()
  await daemon.submit("oversee", { start: "scan" })
  await daemon.submit("oversee", { start: "scan" })
  await waitFor(async () => (launcher.spawned.length ? true : null))
  // brief settle: a second spawn would land within the same tick chain
  await new Promise((r) => setTimeout(r, 50))
  expect(launcher.spawned.filter((s) => s.name.startsWith("wc-run-oversee-"))).toHaveLength(1)
})

test("deleting the chart mid-run stops the run session", async () => {
  await boot()
  await daemon.submit("oversee", { start: "scan" })
  const sup = await waitFor(async () => launcher.spawned.find((s) => s.name.startsWith("wc-run-oversee-")) ?? null)
  await daemon.deleteChart("oversee", { force: true })
  await waitFor(async () => (launcher.stopped.includes(sup.name) ? true : null))
  expect(launcher.stopped).toContain(sup.name)
})

test("a hot-reload leaves the running run session untouched", async () => {
  await boot()
  await daemon.submit("oversee", { start: "scan" })
  const sup = await waitFor(async () => launcher.spawned.find((s) => s.name.startsWith("wc-run-oversee-")) ?? null)
  await daemon.updateChart("oversee", SUP_CHART.replace('brief: "Resolve routing gates; leave approvals to a human."', 'brief: "edited"'))
  expect(launcher.stopped).not.toContain(sup.name)
  expect(launcher.spawned.filter((s) => s.name.startsWith("wc-run-oversee-"))).toHaveLength(1) // not re-spawned
})

test("a run session that spawns AFTER the chart is deleted is torn down, not leaked", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-late-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "oversee.yaml"), SUP_CHART)
  // Launcher whose spawnSession resolves only when released, so the chart can
  // be deleted while the spawn is still in flight.
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const stopped: string[] = []
  const spawnedNames: string[] = []
  const launch = {
    async spawnSession(o: { name: string }) { spawnedNames.push(o.name); await gate; return { name: o.name } },
    async stopSession(n: string) { stopped.push(n) },
    async deleteSession(_n: string) {},
    async enterPrompt(_n: string, _t: string) { return true },
  }
  const d = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher: launch })
  await d.start()
  await d.submit("oversee", { start: "scan" })
  await waitFor(async () => (spawnedNames.length ? true : null)) // spawn in flight, gated
  await d.deleteChart("oversee", { force: true }) // delete BEFORE the spawn resolves
  release()
  await waitFor(async () => (stopped.includes(spawnedNames[0]) ? true : null))
  expect(stopped).toContain(spawnedNames[0]) // late session torn down, not leaked
})

test("daemon restart mid-run recomputes the SAME session name and reclaims the stale session (409 path)", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-restart-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "oversee.yaml"), SUP_CHART)
  const storeDir = join(root, "store")

  // First daemon life: a marble blocks at the gate (run stays live).
  const l1 = new FakeLauncher()
  const d1 = new Daemon({ chartsDir, storeDir, client: new FakeCanvas(), launcher: l1 })
  await d1.start()
  await d1.submit("oversee", { start: "scan" })
  const first = await waitFor(async () => l1.spawned.find((s) => s.name.startsWith("wc-run-oversee-")) ?? null)

  // Second daemon life over the SAME store: boot recovery must derive the same
  // deterministic name; the stale session (simulated via occupied) is cleared
  // once and the respawn lands — no invisible orphan.
  const l2 = new FakeLauncher()
  l2.occupied.add(first.name)
  const d2 = new Daemon({ chartsDir, storeDir, client: new FakeCanvas(), launcher: l2 })
  await d2.start()
  const second = await waitFor(async () => l2.spawned.find((s) => s.name.startsWith("wc-run-oversee-")) ?? null)
  expect(second.name).toBe(first.name) // deterministic across restarts
  expect(l2.deleted).toContain(first.name) // stale record cleared, not retried-forever
  expect(second.prompt).toContain("the daemon restarted mid-run") // recovery noted in the brief
})

test("a chart without a supervisor block never spawns a run session", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-nosup-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "plain.yaml"), `
name: plain
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: done }
`)
  const l = new FakeLauncher()
  const d = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher: l })
  await d.start()
  await d.submit("plain", { start: "scan" })
  await new Promise((r) => setTimeout(r, 50))
  expect(l.spawned).toHaveLength(0)
})

test("a launcher that always rejects never blocks the marble (unsupervised run)", async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-reject-"))
  const chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  // Straight-through chart: source → end, so the marble completes on its own.
  await writeFile(join(chartsDir, "solo.yaml"), `
name: solo
supervisor:
  brief: watch
nodes:
  - id: scan
    type: source
    config: { trigger: api }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: scan, to: done }
`)
  const launch = {
    async spawnSession(): Promise<{ name: string }> { throw new Error("tinstar down") },
    async stopSession(_n: string) {},
    async deleteSession(_n: string) {},
    async enterPrompt(_n: string, _t: string) { return false },
  }
  const d = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher: launch })
  await d.start()
  const m = await d.submit("solo", { start: "scan" })
  const done = await waitFor(async () => {
    const cur = await d.marble("solo", m.id)
    return cur?.status === "done" ? cur : null
  })
  expect(done.status).toBe("done")
})
