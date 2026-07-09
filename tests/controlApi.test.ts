import { test, expect, beforeEach, afterEach } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeFile, mkdtemp } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { createControlApi } from "../src/controlApi"
import { clearRegistry } from "../src/registry"
import { registerBuiltins } from "../src/nodeTypes"
import { FakeCanvas } from "./fakes"
import { waitFor } from "./poll"

const CHART = `
name: demo
nodes:
  - id: ingest
    type: source
    config: { trigger: api }
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: ingest, to: done }
`

let daemon: Daemon
let server: ReturnType<typeof Bun.serve>
let base: string

beforeEach(async () => {
  clearRegistry(); registerBuiltins()
  const dir = await mkdtemp(join(tmpdir(), "wc-api-"))
  const path = join(dir, "demo.yaml")
  await writeFile(path, CHART)
  daemon = new Daemon({ charts: [path], storeDir: join(dir, "store"), client: new FakeCanvas() })
  await daemon.start()
  server = createControlApi(daemon, 0)
  base = `http://localhost:${server.port}`
})
afterEach(() => server.stop(true))

test("GET /api/charts lists charts", async () => {
  const res = await fetch(`${base}/api/charts`)
  expect(await res.json()).toEqual({ charts: ["demo"] })
})

test("POST /api/charts/:name/marbles submits a marble", async () => {
  const res = await fetch(`${base}/api/charts/demo/marbles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ context: { x: 1 } }),
  })
  expect(res.status).toBe(201)
  const body = (await res.json()) as any
  expect(body.id).toBeTruthy()
})

test("GET /api/charts/:name/marbles lists submitted marbles", async () => {
  await fetch(`${base}/api/charts/demo/marbles`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  const body = await waitFor(async () => {
    const res = await fetch(`${base}/api/charts/demo/marbles`)
    const b = (await res.json()) as any
    return b.marbles?.length >= 1 ? b : null
  }, { label: "submitted marble appears in list" })
  expect(Array.isArray(body.marbles)).toBe(true)
  expect(body.marbles.length).toBeGreaterThanOrEqual(1)
})

test("unknown chart returns 400", async () => {
  const res = await fetch(`${base}/api/charts/nope/marbles`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  expect(res.status).toBe(400)
})

test("unknown route returns 404", async () => {
  const res = await fetch(`${base}/api/whatever`)
  expect(res.status).toBe(404)
})

test("POST /api/charts/reload picks up a chart dropped into the store dir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wc-api-reload-"))
  await writeFile(join(dir, "demo.yaml"), CHART)
  const d = new Daemon({ charts: [], chartsDir: dir, storeDir: join(dir, "store"), client: new FakeCanvas() })
  await d.start()
  const srv = createControlApi(d, 0)
  try {
    const apiBase = `http://localhost:${srv.port}`
    await writeFile(join(dir, "later.yaml"), CHART.replace("name: demo", "name: later"))
    const res = await fetch(`${apiBase}/api/charts/reload`, { method: "POST" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ loaded: ["later"], skipped: [], errors: [] })
    expect(d.charts().sort()).toEqual(["demo", "later"])

    // An in-place edit of a LIVE chart is still not re-read, but it now comes back
    // in `skipped` — previously this returned {loaded: []} with a 200, identical to
    // a rescan that had genuinely nothing to do.
    await writeFile(join(dir, "later.yaml"), CHART.replace("name: demo", "name: later").replace("config: { outcome: success }", "config: { outcome: failure }"))
    const res2 = await fetch(`${apiBase}/api/charts/reload`, { method: "POST" })
    expect(res2.status).toBe(200)
    expect(await res2.json()).toEqual({ loaded: [], skipped: ["later"], errors: [] })
  } finally {
    srv.stop(true)
  }
})

test("POST /api/charts/reload returns 501 when no chart store is configured", async () => {
  // the suite-level daemon is built without chartsDir
  const res = await fetch(`${base}/api/charts/reload`, { method: "POST" })
  expect(res.status).toBe(501)
})

test("GET /api/charts/:name/nodes/:id/logs returns a delta and advances the cursor", async () => {
  await fetch(`${base}/api/charts/demo/marbles`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  // lifecycle events land in the per-node feed even for non-shell nodes
  let res!: Response
  const body = await waitFor(async () => {
    res = await fetch(`${base}/api/charts/demo/nodes/ingest/logs?since=0`)
    const b = (await res.json()) as any
    // ingest (source) emits TWO events into its feed: `enter`, then `traverse`
    // as the marble leaves for `done`. Wait for the traverse so the feed is fully
    // settled before we capture nextSeq — otherwise the later `since=nextSeq`
    // fetch races the not-yet-arrived traverse event and returns a non-empty
    // delta (the ~10% flake this guards against).
    return b.lines?.some((l: any) => String(l.line).startsWith("traverse")) ? b : null
  }, { label: "ingest log feed settled (enter + traverse)" })
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
  expect(body.lines.every((l: any) => l.node === "ingest")).toBe(true)
  expect(body.nextSeq).toBeGreaterThan(0)

  // cursor advances: since=nextSeq returns nothing new
  const empty = await (await fetch(`${base}/api/charts/demo/nodes/ingest/logs?since=${body.nextSeq}`)).json() as any
  expect(empty.lines).toEqual([])
  expect(empty.nextSeq).toBe(body.nextSeq)
})

test("GET .../nodes/:id/logs on an unknown node is an empty delta, not an error", async () => {
  const res = await fetch(`${base}/api/charts/demo/nodes/ghost/logs`)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ lines: [], nextSeq: 0 })
})

test("GET /api/charts/:name/state returns the bounded view aggregate with CORS", async () => {
  await fetch(`${base}/api/charts/demo/marbles`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  let res!: Response
  // the marble finished at the 'done' end node → tallied there
  const body = await waitFor(async () => {
    res = await fetch(`${base}/api/charts/demo/state`)
    const b = (await res.json()) as any
    return b.ends?.done?.total >= 1 ? b : null
  }, { label: "marble tallied at the 'done' end node" })
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*")
  expect(Array.isArray(body.live)).toBe(true)
  expect(typeof body.ends).toBe("object")
  expect(body.ends.done?.total).toBeGreaterThanOrEqual(1)
})
