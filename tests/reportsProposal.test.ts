// tests/reportsProposal.test.ts — run reports + improvement proposals
// (supervised runs, U6/U7): storage, validation (runId traversal, proposal
// parse-at-POST), the hash-pinned apply seam, and /def's brief redaction.
import { test, expect, beforeEach, afterEach } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeFile, mkdtemp, mkdir, readdir, readFile } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { createControlApi } from "../src/controlApi"
import { ChartStore } from "../src/chartStore"
import { clearRegistry } from "../src/registry"
import { registerBuiltins } from "../src/nodeTypes"
import { FakeCanvas, FakeLauncher } from "./fakes"
import { waitFor } from "./poll"

const CHART = `
name: demo
supervisor:
  brief: "top secret operational notes"
nodes:
  - id: ingest
    type: source
    config: { trigger: api }
  - id: gate
    type: human
    decider: agent
    config: {}
  - id: done
    type: end
    config: { outcome: success }
edges:
  - { from: ingest, to: gate }
  - { from: gate, to: done, name: ok }
`

const PLAIN = `
name: plain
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
let chartsDir: string

beforeEach(async () => {
  clearRegistry(); registerBuiltins()
  const root = await mkdtemp(join(tmpdir(), "wc-rp-"))
  chartsDir = join(root, "charts"); await mkdir(chartsDir, { recursive: true })
  await writeFile(join(chartsDir, "demo.yaml"), CHART)
  await writeFile(join(chartsDir, "plain.yaml"), PLAIN)
  daemon = new Daemon({ chartsDir, storeDir: join(root, "store"), client: new FakeCanvas(), launcher: new FakeLauncher() })
  await daemon.start()
  server = createControlApi(daemon, 0)
  base = `http://localhost:${server.port}`
})
afterEach(() => server.stop(true))

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// --- reports ---

test("report round-trip: POST stores, list shows newest-first, GET returns the markdown", async () => {
  expect((await post("/api/charts/demo/reports", { runId: "abc123", markdown: "# run went fine" })).status).toBe(201)
  const list = (await (await fetch(`${base}/api/charts/demo/reports`)).json()) as any
  expect(list.reports.map((r: any) => r.runId)).toEqual(["abc123"])
  const one = (await (await fetch(`${base}/api/charts/demo/reports/abc123`)).json()) as any
  expect(one.markdown).toBe("# run went fine")
  // Not visible under another chart.
  const other = (await (await fetch(`${base}/api/charts/plain/reports`)).json()) as any
  expect(other.reports).toEqual([])
})

test("a traversal runId is rejected before any fs op, on both write and read", async () => {
  const w = await post("/api/charts/demo/reports", { runId: "../../evil", markdown: "x" })
  expect(w.status).toBe(400)
  const r = await fetch(`${base}/api/charts/demo/reports/..%2F..%2Fevil`)
  expect(r.status).toBe(400)
  // Nothing escaped: the charts dir holds only the two charts.
  const files = await readdir(chartsDir)
  expect(files.sort()).toEqual(["demo.yaml", "plain.yaml"])
})

test("report validation: missing runId, missing markdown, oversized markdown, unknown chart", async () => {
  expect((await post("/api/charts/demo/reports", { markdown: "x" })).status).toBe(400)
  expect((await post("/api/charts/demo/reports", { runId: "a1" })).status).toBe(400)
  expect((await post("/api/charts/demo/reports", { runId: "a1", markdown: "y".repeat(513 * 1024) })).status).toBe(400)
  expect((await post("/api/charts/ghost/reports", { runId: "a1", markdown: "x" })).status).toBe(404)
})

test("report writes are loopback-only", async () => {
  server.stop(true)
  server = createControlApi(daemon, 0, { resolveAddr: () => "100.64.0.7" }) // tailnet peer, not loopback
  base = `http://localhost:${server.port}`
  const res = await post("/api/charts/demo/reports", { runId: "a1", markdown: "x" })
  expect(res.status).toBe(403)
  // Reads still ride the base trust gate (tailnet allowed).
  expect((await fetch(`${base}/api/charts/demo/reports`)).status).toBe(200)
})

test("chart delete keeps reports by default (audit) and wipes them with purge", async () => {
  await post("/api/charts/demo/reports", { runId: "keep1", markdown: "x" })
  await daemon.deleteChart("demo", { force: true })
  expect(await readdir(join(chartsDir, "demo.reports"))).toEqual(["run-keep1.md"])
  // Re-register and delete with purge.
  await daemon.registerChart(CHART)
  await post("/api/charts/demo/reports", { runId: "keep2", markdown: "x" })
  await daemon.deleteChart("demo", { force: true, purge: true })
  const files = await readdir(chartsDir)
  expect(files.some((f) => f === "demo.reports")).toBe(false)
})

// --- proposals ---

test("proposal round-trip: validated at POST, served by GET, dismissed by DELETE", async () => {
  const improved = CHART.replace("top secret operational notes", "better notes")
  const res = await post("/api/charts/demo/proposal", { yaml: improved, rationale: "clearer brief", runId: "r1" })
  expect(res.status).toBe(201)
  const got = (await (await fetch(`${base}/api/charts/demo/proposal`)).json()) as any
  expect(got.yaml).toBe(improved)
  expect(got.rationale).toBe("clearer brief")
  expect(got.baseHash).toBeTruthy()
  const del = await fetch(`${base}/api/charts/demo/proposal`, { method: "DELETE" })
  expect(del.status).toBe(200)
  expect((await fetch(`${base}/api/charts/demo/proposal`)).status).toBe(404)
  expect((await fetch(`${base}/api/charts/demo/proposal`, { method: "DELETE" })).status).toBe(404)
})

test("an invalid or name-mismatched proposal is rejected with the error and never stored", async () => {
  const bad = await post("/api/charts/demo/proposal", { yaml: "name: demo\nnodes: []" })
  expect(bad.status).toBe(400)
  const renamed = await post("/api/charts/demo/proposal", { yaml: PLAIN })
  expect(renamed.status).toBe(400)
  expect((await (await fetch(`${base}/api/charts/demo/proposal`)).text())).toContain("no pending proposal")
})

test("REGRESSION: the proposal sidecar is invisible to the chart store — no clobber via reload", async () => {
  await post("/api/charts/demo/proposal", { yaml: CHART.replace("top secret operational notes", "v2") })
  const names = await new ChartStore(chartsDir).listNames()
  expect(names.sort()).toEqual(["demo", "plain"]) // no "demo.proposal"
  const { loaded } = await daemon.loadNewCharts()
  expect(loaded).toEqual([]) // rescan installs nothing new
  expect(daemon.charts().sort()).toEqual(["demo", "plain"])
})

test("apply: hash-checked, backed up, hot-reloaded, sidecar cleared — and a concurrent submit serializes", async () => {
  const improved = CHART.replace("top secret operational notes", "improved brief")
  await post("/api/charts/demo/proposal", { yaml: improved })
  const [applyRes, m] = await Promise.all([
    post("/api/charts/demo/proposal/apply", {}),
    daemon.submit("plain", {}), // different chart, same global mutex — must not deadlock
  ])
  expect(applyRes.status).toBe(200)
  const body = (await applyRes.json()) as any
  expect(body.backup).toMatch(/^demo\.yaml\.\d+\.bak$/)
  expect(m.id).toBeTruthy()
  // Backup holds the PRE-apply content; live chart now carries the new brief.
  const bak = await readFile(join(chartsDir, body.backup), "utf8")
  expect(bak).toContain("top secret operational notes")
  expect(await readFile(join(chartsDir, "demo.yaml"), "utf8")).toContain("improved brief")
  expect((await fetch(`${base}/api/charts/demo/proposal`)).status).toBe(404) // cleared
  // The .bak is invisible to the store.
  expect((await new ChartStore(chartsDir).listNames()).sort()).toEqual(["demo", "plain"])
})

test("apply refuses while ANY marble is live (409 live_marbles), leaving the proposal pending", async () => {
  await post("/api/charts/demo/proposal", { yaml: CHART.replace("top secret operational notes", "v2") })
  await daemon.submit("demo", {}) // parks at the gate — live
  await waitFor(async () => ((await daemon.marbles("demo")).some((m) => m.status === "blocked") ? true : null))
  const res = await post("/api/charts/demo/proposal/apply", {})
  expect(res.status).toBe(409)
  expect(((await res.json()) as any).conflict).toBe("live_marbles")
  expect((await fetch(`${base}/api/charts/demo/proposal`)).status).toBe(200) // still pending
  expect(await readFile(join(chartsDir, "demo.yaml"), "utf8")).toContain("top secret") // chart untouched
})

test("apply refuses a stale proposal (chart edited after authoring) with 409 proposal_stale", async () => {
  await post("/api/charts/demo/proposal", { yaml: CHART.replace("top secret operational notes", "proposal v1") })
  // A manual edit lands after the proposal was authored.
  await daemon.updateChart("demo", CHART.replace("top secret operational notes", "manual edit"))
  const res = await post("/api/charts/demo/proposal/apply", {})
  expect(res.status).toBe(409)
  expect(((await res.json()) as any).conflict).toBe("proposal_stale")
  // The manual edit survives; the proposal stays pending for review.
  expect(await readFile(join(chartsDir, "demo.yaml"), "utf8")).toContain("manual edit")
  expect((await fetch(`${base}/api/charts/demo/proposal`)).status).toBe(200)
})

test("apply with no pending proposal is a 404", async () => {
  expect((await post("/api/charts/demo/proposal/apply", {})).status).toBe(404)
})

// --- /def exposure ---

test("/def exposes supervisor config with a brief PRESENCE flag — never the text", async () => {
  const res = await fetch(`${base}/api/charts/demo/def`)
  const def = (await res.json()) as any
  expect(def.supervisor).toEqual({
    brief: true,
    events: ["blocked", "failed"],
    heartbeat: "10m",
    improve: "propose",
  })
  expect(JSON.stringify(def)).not.toContain("top secret") // redaction regression
  const plain = (await (await fetch(`${base}/api/charts/plain/def`)).json()) as any
  expect(plain.supervisor).toBeUndefined()
})

// --- review-hardening regressions (ce-code-review findings) ---

test("REGRESSION: GET /proposal is loopback-only — raw chart YAML never reaches the tailnet", async () => {
  const improved = CHART.replace("top secret operational notes", "still secret notes")
  await post("/api/charts/demo/proposal", { yaml: improved })
  server.stop(true)
  server = createControlApi(daemon, 0, { resolveAddr: () => "100.64.0.7" }) // tailnet peer
  base = `http://localhost:${server.port}`
  const res = await fetch(`${base}/api/charts/demo/proposal`)
  expect(res.status).toBe(403) // /def redacts for the tailnet; raw YAML must not bypass it
  expect(await res.text()).not.toContain("still secret notes")
})

test("REGRESSION: chart delete clears a pending proposal even without purge", async () => {
  await post("/api/charts/demo/proposal", { yaml: CHART.replace("top secret operational notes", "v2") })
  await daemon.deleteChart("demo", { force: true })
  await daemon.registerChart(CHART) // same name, fresh chart
  expect((await fetch(`${base}/api/charts/demo/proposal`)).status).toBe(404) // no ghost proposal
})

test("an oversized proposal is rejected before parsing", async () => {
  const padded = CHART + `\n# ${"x".repeat(513 * 1024)}`
  expect((await post("/api/charts/demo/proposal", { yaml: padded })).status).toBe(400)
})

test("a corrupt proposal sidecar surfaces a clear 500, not an opaque parse crash", async () => {
  await post("/api/charts/demo/proposal", { yaml: CHART.replace("top secret operational notes", "v2") })
  // Truncate the sidecar on disk to simulate a partial write / hand-edit.
  await writeFile(join(chartsDir, "demo.proposal.json"), '{"yaml": "name: demo', "utf8")
  const get = await fetch(`${base}/api/charts/demo/proposal`)
  expect(get.status).toBe(500)
  expect(await get.text()).toContain("corrupt")
  const apply = await post("/api/charts/demo/proposal/apply", {})
  expect(apply.status).toBe(500)
})
