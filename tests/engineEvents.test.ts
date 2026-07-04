import { test, expect, beforeEach } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { z } from "zod"
import { Engine, newMarble, type EngineEvent } from "../src/engine"
import { MarbleStore } from "../src/store"
import { registerBuiltins } from "../src/nodeTypes"
import { clearRegistry, registerNodeType } from "../src/registry"
import type { Chart } from "../src/types"

beforeEach(() => {
  clearRegistry()
  registerBuiltins()
  registerNodeType({
    type: "waiter",
    configSchema: z.object({}).passthrough(),
    run: async () => ({ block: true }),
  })
})

function store() { return new MarbleStore(join(tmpdir(), "wc-ev-" + crypto.randomUUID().slice(0, 8))) }

test("a linear run emits enter/traverse/end in order", async () => {
  const chart: Chart = {
    name: "lin",
    nodes: [
      { id: "s", type: "source", config: {} },
      { id: "done", type: "end", config: { outcome: "success" } },
    ],
    edges: [{ from: "s", to: "done" }],
  }
  const events: EngineEvent[] = []
  const st = store(); await st.init()
  const eng = new Engine({ chart, store: st, onEvent: (e) => events.push(e) })
  const m = newMarble("lin", "s")
  await eng.submit(m); await eng.drain()
  expect(events.map((e) => e.type)).toEqual(["enter", "traverse", "enter", "end"])
  const end = events.at(-1) as Extract<EngineEvent, { type: "end" }>
  expect(end.outcome).toBe("success")
})

test("block + signal emit blocked and signaled events", async () => {
  const chart: Chart = {
    name: "blk",
    nodes: [
      { id: "wait", type: "waiter", config: {} },
      { id: "done", type: "end", config: { outcome: "success" } },
    ],
    edges: [{ from: "wait", to: "done", name: "go" }],
  }
  const events: EngineEvent[] = []
  const st = store(); await st.init()
  const eng = new Engine({ chart, store: st, onEvent: (e) => events.push(e) })
  const m = newMarble("blk", "wait")
  await eng.submit(m); await eng.drain()
  expect(events.at(-1)?.type).toBe("blocked")

  await eng.signal(m.id, { next: "go" })
  await eng.drain()
  const types = events.map((e) => e.type)
  expect(types).toContain("signaled")
  expect(types.at(-1)).toBe("end")
  const trav = events.find((e) => e.type === "traverse") as Extract<EngineEvent, { type: "traverse" }>
  expect(trav.edge).toBe("go")
})

test("a failure emits a failed event with the error", async () => {
  registerNodeType({
    type: "boom",
    configSchema: z.object({}).passthrough(),
    run: async () => { throw new Error("kapow") },
  })
  const chart: Chart = { name: "f", nodes: [{ id: "a", type: "boom", config: {} }], edges: [] }
  const events: EngineEvent[] = []
  const st = store(); await st.init()
  const eng = new Engine({ chart, store: st, onEvent: (e) => events.push(e) })
  await eng.submit(newMarble("f", "a")); await eng.drain()
  const failed = events.find((e) => e.type === "failed") as Extract<EngineEvent, { type: "failed" }>
  expect(failed.error).toContain("kapow")
})

// --- onHookEvent observer (supervised runs) — the hook-vocabulary seam the run
// supervisor's doorbells hang on. Independent of the chart's hooks: block.

import { registerNodeType as regNT, clearRegistry as clearReg } from "../src/registry"
import { registerBuiltins as regBuiltins } from "../src/nodeTypes"
import { z as zod } from "zod"
import { MarbleStore as MStore } from "../src/store"
import { mkdtempSync as mkdtmp } from "node:fs"
import { tmpdir as osTmp } from "node:os"
import { join as pjoin } from "node:path"
import type { Chart as ChartT, HookEvent as HookEventT } from "../src/types"

function obsStore(): MStore {
  return new MStore(mkdtmp(pjoin(osTmp(), "wc-ohe-")))
}

const obsChart = (nodes: ChartT["nodes"], edges: ChartT["edges"]): ChartT => ({ name: "ohe", nodes, edges })

async function observedRun(chart: ChartT, start: string, observer?: (e: HookEventT) => void) {
  const st = obsStore()
  await st.init()
  const events: { event: HookEventT; node: string; marble: string }[] = []
  const eng = new Engine({
    chart,
    store: st,
    onHookEvent: (event, marble, node) => {
      events.push({ event, node: node.id, marble: marble.id })
      observer?.(event)
    },
  })
  const m = newMarble(chart.name, start)
  await eng.submit(m)
  await eng.drain()
  return { events, marble: () => st.load(m.id) }
}

test("onHookEvent sees the full seven-name vocabulary across a run, without a hooks: block", async () => {
  clearReg(); regBuiltins()
  const c = obsChart(
    [
      { id: "in", type: "source", config: {} },
      { id: "work", type: "shell", config: { on_enter: "true" } },
      { id: "out", type: "end", config: { outcome: "success" } },
    ],
    [{ from: "in", to: "work", name: "go" }, { from: "work", to: "out" }],
  )
  const { events, marble } = await observedRun(c, "in")
  expect((await marble())?.status).toBe("done")
  const names = events.map((e) => e.event)
  // start is the derived first-enter; leave/traverse fire per hop; end at the sink.
  expect(names).toContain("start")
  expect(names).toContain("enter")
  expect(names).toContain("leave")
  expect(names).toContain("traverse")
  expect(names).toContain("end")
})

test("onHookEvent reports blocked at a gate and failed on a throwing node", async () => {
  clearReg(); regBuiltins()
  regNT({ type: "waiter", configSchema: zod.object({}).passthrough(), run: async () => ({ block: true }) })
  regNT({ type: "boom", configSchema: zod.object({}).passthrough(), run: async () => { throw new Error("boom") } })

  const gated = obsChart(
    [{ id: "in", type: "source", config: {} }, { id: "gate", type: "waiter", config: {} }],
    [{ from: "in", to: "gate" }],
  )
  const g = await observedRun(gated, "in")
  expect(g.events.map((e) => e.event)).toContain("blocked")

  const failing = obsChart(
    [{ id: "in", type: "source", config: {} }, { id: "bad", type: "boom", config: {} }],
    [{ from: "in", to: "bad" }],
  )
  const f = await observedRun(failing, "in")
  expect(f.events.map((e) => e.event)).toContain("failed")
  expect((await f.marble())?.status).toBe("failed")
})

test("a throwing onHookEvent observer never changes the marble's outcome", async () => {
  clearReg(); regBuiltins()
  const c = obsChart(
    [
      { id: "in", type: "source", config: {} },
      { id: "out", type: "end", config: { outcome: "success" } },
    ],
    [{ from: "in", to: "out" }],
  )
  const { marble } = await observedRun(c, "in", () => {
    throw new Error("observer boom")
  })
  expect((await marble())?.status).toBe("done")
})
