// tests/daemonReload.test.ts — hot pickup of newly-dropped chart files without a
// daemon restart. loadNewCharts() rescans the chart-store dir and installs any
// *.yaml not already live; it is additive-only (edits/deletes stay with PUT/DELETE).
import { test, expect, beforeEach } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { writeFile, mkdtemp } from "node:fs/promises"
import { Daemon } from "../src/daemon"
import { shouldWatch } from "../src/main"
import { ChartError } from "../src/chartStore"
import { clearRegistry } from "../src/registry"
import { FakeCanvas, FakeLauncher } from "./fakes"
import { waitFor } from "./poll"

const chart = (name: string) => `
name: ${name}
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

beforeEach(() => clearRegistry())

// A daemon whose chart-store dir IS its boot dir (the common lone-dir default).
async function makeDaemon(canvas = new FakeCanvas()) {
  const dir = await mkdtemp(join(tmpdir(), "wc-reload-"))
  await writeFile(join(dir, "first.yaml"), chart("first"))
  const d = new Daemon({
    charts: [join(dir, "first.yaml")],
    chartsDir: dir,
    storeDir: join(dir, "store"),
    client: canvas,
    launcher: new FakeLauncher(),
    baseUrl: "http://localhost:5330",
    publicUrl: "http://tailnet:5331",
    autoWidgets: true, // this suite asserts a widget is ensured per new chart
  })
  await d.start()
  return { d, dir, canvas }
}

test("loadNewCharts picks up a chart dropped into the dir after boot", async () => {
  const { d, dir, canvas } = await makeDaemon()
  expect(d.charts()).toEqual(["first"])
  const widgetsBefore = canvas.ensured.length

  await writeFile(join(dir, "second.yaml"), chart("second"))
  const res = await d.loadNewCharts()

  expect(res.loaded).toEqual(["second"])
  expect(res.errors).toEqual([])
  expect(d.charts().sort()).toEqual(["first", "second"])
  // newly-live chart gets its own Tinstar widget, just like a boot-loaded one
  expect(canvas.ensured.length).toBe(widgetsBefore + 1)
  expect(canvas.ensured.at(-1)!.url).toBe("http://tailnet:5331/ui/charts/second")
})

test("loadNewCharts is additive-only and idempotent: a second rescan loads nothing", async () => {
  const { d, dir } = await makeDaemon()
  await writeFile(join(dir, "second.yaml"), chart("second"))
  await d.loadNewCharts()

  const again = await d.loadNewCharts()
  expect(again.loaded).toEqual([])
  expect(again.errors).toEqual([])
  expect(d.charts().sort()).toEqual(["first", "second"])
})

test("loadNewCharts reports a malformed chart without crashing or skipping good ones", async () => {
  const { d, dir } = await makeDaemon()
  await writeFile(join(dir, "broken.yaml"), "name: broken\nnodes: [oops not a node]\n")
  await writeFile(join(dir, "good.yaml"), chart("good"))

  const res = await d.loadNewCharts()

  expect(res.loaded).toEqual(["good"]) // the good chart still came live
  expect(res.errors.map((e) => e.name)).toEqual(["broken"])
  expect(res.errors[0].error).toBeTruthy()
  expect(d.charts().sort()).toEqual(["first", "good"])
})

test("watchCharts auto-loads a chart dropped into the dir, then stops on dispose", async () => {
  const { d, dir } = await makeDaemon()
  const stop = d.watchCharts(20) // short debounce for the test

  await writeFile(join(dir, "watched.yaml"), chart("watched"))
  await waitFor(
    async () => (d.charts().includes("watched") ? true : null),
    { label: "watcher picks up the new chart" },
  )
  expect(d.charts().sort()).toEqual(["first", "watched"])

  // After dispose, a further drop is NOT auto-loaded.
  stop()
  await writeFile(join(dir, "after.yaml"), chart("after"))
  await new Promise((r) => setTimeout(r, 100))
  expect(d.charts().includes("after")).toBe(false)
})

test("boot skips a malformed chart instead of crashing, and records it in bootErrors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wc-boot-bad-"))
  await writeFile(join(dir, "good.yaml"), chart("good"))
  await writeFile(join(dir, "broken.yaml"), "name: broken\nnodes: [oops not a node]\n")
  const d = new Daemon({
    charts: [join(dir, "good.yaml"), join(dir, "broken.yaml")],
    chartsDir: dir,
    storeDir: join(dir, "store"),
    client: new FakeCanvas(),
    launcher: new FakeLauncher(),
  })

  await d.start() // must NOT throw

  expect(d.charts()).toEqual(["good"])
  expect(d.bootErrors.map((e) => e.name)).toContain("broken")
  expect(d.bootErrors.find((e) => e.name === "broken")!.error).toBeTruthy()
  // `broken` is in BOTH the explicit list and the store dir; it must be recorded
  // exactly once, not double-loaded by the store-dir loop after the explicit
  // loop's install failed (the `attempted` guard, not just `runtimes.has`).
  expect(d.bootErrors.filter((e) => e.name === "broken")).toHaveLength(1)
})

// The default is the feature: dropping a chart in must go live with no reload.
// Pinned here because an inverted gate is silent at runtime — nothing errors,
// charts just stop appearing.
test("auto-pickup is on by default and opts out only on exactly WHOACHART_WATCH=0", () => {
  expect(shouldWatch({})).toBe(true) // unset → watch
  expect(shouldWatch({ WHOACHART_WATCH: "0" })).toBe(false) // the one opt-out
  expect(shouldWatch({ WHOACHART_WATCH: "1" })).toBe(true) // legacy explicit opt-in still watches
  // Not a truthiness check: only "0" disables, so a stray value can't silently
  // switch auto-pickup off and leave the user typing `whoachart reload` forever.
  expect(shouldWatch({ WHOACHART_WATCH: "" })).toBe(true)
  expect(shouldWatch({ WHOACHART_WATCH: "false" })).toBe(true)
})

// Guards the claim that makes default-on safe for in-place editing: the watcher
// is additive-only, so re-saving a chart that is ALREADY live never re-installs
// it (and so can never swap a half-typed file in under running marbles). Edits
// stay an explicit PUT.
test("watchCharts ignores in-place edits to an already-live chart", async () => {
  const { d, dir } = await makeDaemon()
  const stop = d.watchCharts(20)
  try {
    // Rewrite `first` (live since boot) with a chart that would NOT parse. If the
    // watcher ever stopped skipping live names, this would surface as a load error
    // or a swapped runtime; additive-only means it is simply never read.
    await writeFile(join(dir, "first.yaml"), "name: first\nnodes: [oops not a node]\n")
    await writeFile(join(dir, "trigger.yaml"), chart("trigger")) // force a rescan
    await waitFor(
      async () => (d.charts().includes("trigger") ? true : null),
      { label: "watcher rescans after the edit" },
    )
    expect(d.charts().sort()).toEqual(["first", "trigger"]) // `first` still live, untouched
  } finally {
    stop()
  }
})

test("loadNewCharts requires a chart store (501 when none configured)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wc-reload-nostore-"))
  await writeFile(join(dir, "first.yaml"), chart("first"))
  const d = new Daemon({
    charts: [join(dir, "first.yaml")],
    storeDir: join(dir, "store"),
    client: new FakeCanvas(),
    launcher: new FakeLauncher(),
  })
  await d.start()
  await expect(d.loadNewCharts()).rejects.toThrow(ChartError)
})

// --- edited-but-skipped charts are REPORTED, not swallowed -------------------
// Pickup stays additive-only (an in-place edit can strand mid-flight marbles, so
// only PUT reloads). What these pin is the signal: before, an ignored edit and a
// genuinely-empty rescan both returned {loaded: []} with a 200, so a rescan that
// silently discarded your change was indistinguishable from success.

test("loadNewCharts reports an edited live chart in `skipped` and still does not reload it", async () => {
  const { d, dir } = await makeDaemon()
  const before = d.def("first").nodes.length

  // Edit `first` in place: add a node. Additive-only pickup must ignore the edit.
  await writeFile(join(dir, "first.yaml"), chart("first").replace("edges:", "  - id: extra\n    type: end\n    config: { outcome: success }\nedges:"))

  const r = await d.loadNewCharts()
  expect(r.loaded).toEqual([])                  // nothing new
  expect(r.skipped).toEqual(["first"])          // ...but we SAW the edit and said so
  expect(r.errors).toEqual([])
  expect(d.def("first").nodes.length).toBe(before) // old definition still served
})

test("an untouched live chart is not reported as skipped", async () => {
  const { d } = await makeDaemon()
  const r = await d.loadNewCharts()
  expect(r.loaded).toEqual([])
  expect(r.skipped).toEqual([]) // nothing changed on disk -> nothing to report
})

test("a chart stops being reported as skipped once PUT reconciles file and runtime", async () => {
  const { d, dir } = await makeDaemon()
  const edited = chart("first").replace("edges:", "  - id: extra\n    type: end\n    config: { outcome: success }\nedges:")
  await writeFile(join(dir, "first.yaml"), edited)
  expect((await d.loadNewCharts()).skipped).toEqual(["first"])

  await d.updateChart("first", edited) // the sanctioned edit path
  expect((await d.loadNewCharts()).skipped).toEqual([]) // file and runtime agree again
  expect(d.def("first").nodes.some((n: { id: string }) => n.id === "extra")).toBe(true)
})

test("an unreadable/unparseable edit is reported as skipped, never as an error or a crash", async () => {
  const { d, dir } = await makeDaemon()
  // Hashing does not parse, so a corrupt live chart is still detectable as changed.
  await writeFile(join(dir, "first.yaml"), "name: first\nnodes: [oops not a node]\n")
  const r = await d.loadNewCharts()
  expect(r.skipped).toEqual(["first"])
  expect(r.errors).toEqual([])       // never re-read => never a parse error
  expect(d.charts()).toContain("first") // and the good definition keeps serving
})
