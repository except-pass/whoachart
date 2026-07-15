import { test, expect, beforeEach } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeFile, mkdtemp } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { clearRegistry } from "../src/registry"
import { SpawnSessionError, type SessionLauncher, type SpawnSessionOpts } from "../src/tinstar"
import { FakeCanvas } from "./fakes"
import { waitForStatus } from "./poll"

// A launcher that faithfully models the ONE Tinstar behavior this bug hinges on:
// a session name is a UNIQUE key while the session is live, so a second create
// with a name that is still live 409s (the real error is
// SpawnSessionError "409 CONFLICT: Session '<name>' already exists"). stop/delete
// free the name again. We don't reuse the shared FakeLauncher here because it
// only 409s on a hand-seeded `occupied` set — it does not reject a still-live
// duplicate, which is exactly the collision under test.
class ConflictLauncher implements SessionLauncher {
  spawned: SpawnSessionOpts[] = []
  stopped: string[] = []
  deleted: string[] = []
  private live = new Set<string>()
  async spawnSession(o: SpawnSessionOpts) {
    if (this.live.has(o.name)) {
      // Mirror TinstarClient.spawnSession's non-OK → SpawnSessionError(409).
      throw new SpawnSessionError(`spawnSession failed: 409 {"error":"Session '${o.name}' already exists"}`, 409)
    }
    this.live.add(o.name)
    this.spawned.push(o)
    return { name: o.name }
  }
  async stopSession(n: string) {
    this.live.delete(n)
    this.stopped.push(n)
  }
  async deleteSession(n: string) {
    this.live.delete(n)
    this.deleted.push(n)
  }
  async enterPrompt() {
    return true
  }
}

// THREE agent nodes back-to-back on ONE marble path — the exact shape that 409'd
// in production (factory-improve.yaml: land-ticket -> evaluate -> land-improvements).
// keep_session:true mirrors that chart exactly and makes the collision
// deterministic: an earlier node's session is never torn down, so a per-marble
// (node-blind) name guarantees a later node's spawn hits a live duplicate.
const KEEP_CHART = `
name: relay-keep
nodes:
  - id: ingest
    type: source
    config: { trigger: api }
  - id: first
    type: agent
    name: First agent
    config: { brief: "Do step one.", keep_session: true }
  - id: second
    type: agent
    name: Second agent
    config: { brief: "Do step two.", keep_session: true }
  - id: third
    type: agent
    name: Third agent
    config: { brief: "Do step three.", keep_session: true }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: ingest, to: first }
  - { from: first, to: second, name: go }
  - { from: second, to: third, name: go }
  - { from: third, to: done, name: go }
`

// Same three-agent-node shape but with the DEFAULT keep_session (false), so the
// daemon fires its (fire-and-forget) teardown between nodes. Per-node naming
// must make each later spawn collision-free without depending on that teardown
// having completed first.
const DROP_CHART = KEEP_CHART.replace(/relay-keep/, "relay-drop").replace(/, keep_session: true/g, "")

beforeEach(() => clearRegistry())

async function makeDaemon(chart: string, name: string, launcher: SessionLauncher) {
  const dir = await mkdtemp(join(tmpdir(), "wc-multi-"))
  const path = join(dir, `${name}.yaml`)
  await writeFile(path, chart)
  const d = new Daemon({
    charts: [path],
    storeDir: join(dir, "store"),
    client: new FakeCanvas(),
    launcher,
    baseUrl: "http://localhost:5330",
  })
  await d.start()
  return d
}

test("three sequential keep_session agent nodes on one marble don't collide (409 regression)", async () => {
  const launcher = new ConflictLauncher()
  const d = await makeDaemon(KEEP_CHART, "relay-keep", launcher)
  const m = await d.submit("relay-keep", {})

  // First agent node: marble blocks with a live session.
  const atFirst = await waitForStatus(() => d.marble("relay-keep", m.id), "blocked", "blocked at first")
  expect(atFirst.node).toBe("first")
  expect(launcher.spawned).toHaveLength(1)

  // Resume: the marble traverses to the SECOND agent node, which spawns its own
  // session. Pre-fix this 409'd (same per-marble name) and the marble ended up
  // "failed"; post-fix it must block cleanly at `second`.
  await d.signal("relay-keep", m.id, { next: "go" })
  const atSecond = await waitForStatus(
    () => d.marble("relay-keep", m.id),
    ["blocked", "failed"],
    "second agent node settled",
  )
  expect(atSecond.status).toBe("blocked") // NOT failed — the crux of the fix
  expect(atSecond.node).toBe("second")
  expect(launcher.spawned).toHaveLength(2)

  // ...and a THIRD, matching the real repro chart's land-ticket -> evaluate ->
  // land-improvements. The third spawn must also clear a still-live first AND
  // second session.
  await d.signal("relay-keep", m.id, { next: "go" })
  const atThird = await waitForStatus(
    () => d.marble("relay-keep", m.id),
    ["blocked", "failed"],
    "third agent node settled",
  )
  expect(atThird.status).toBe("blocked")
  expect(atThird.node).toBe("third")

  // Three distinct sessions, each scoped to its node so kept sessions never clash.
  expect(launcher.spawned).toHaveLength(3)
  const [n1, n2, n3] = launcher.spawned.map((s) => s.name)
  expect(new Set([n1, n2, n3]).size).toBe(3)
  for (const n of [n1, n2, n3]) expect(n).toContain(m.id)
  expect(n1).toContain("first")
  expect(n2).toContain("second")
  expect(n3).toContain("third")

  // keep_session:true means the earlier sessions were NEVER torn down — that is
  // exactly why per-node naming (not teardown) is what averts the collision.
  expect(launcher.stopped).not.toContain(n1)
  expect(launcher.stopped).not.toContain(n2)

  // The marble finishes the relay end-to-end.
  await d.signal("relay-keep", m.id, { next: "go" })
  const fin = await waitForStatus(() => d.marble("relay-keep", m.id), "done", "reached end")
  expect(fin.node).toBe("done")
})

test("three sequential default (keep_session:false) agent nodes tear down and don't collide", async () => {
  const launcher = new ConflictLauncher()
  const d = await makeDaemon(DROP_CHART, "relay-drop", launcher)
  const m = await d.submit("relay-drop", {})

  await waitForStatus(() => d.marble("relay-drop", m.id), "blocked", "blocked at first")
  await d.signal("relay-drop", m.id, { next: "go" })

  const atSecond = await waitForStatus(
    () => d.marble("relay-drop", m.id),
    ["blocked", "failed"],
    "second agent node settled",
  )
  expect(atSecond.status).toBe("blocked")
  expect(atSecond.node).toBe("second")

  await d.signal("relay-drop", m.id, { next: "go" })
  const atThird = await waitForStatus(
    () => d.marble("relay-drop", m.id),
    ["blocked", "failed"],
    "third agent node settled",
  )
  expect(atThird.status).toBe("blocked")
  expect(atThird.node).toBe("third")

  // Each earlier node's session was torn down on signal (default keep_session:
  // false), and every spawn still had a distinct, non-colliding name.
  const [n1, n2, n3] = launcher.spawned.map((s) => s.name)
  expect(new Set([n1, n2, n3]).size).toBe(3)
  expect(launcher.stopped).toContain(n1)
  expect(launcher.stopped).toContain(n2)
})
