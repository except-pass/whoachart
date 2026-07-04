// tests/uiReportsPanel.test.ts — DOM behavior of the run-reports panel: lazy
// mount, poll-driven appearance (the overnight-run flow), newest-first cap,
// escape-first markdown, and poller teardown on unmount. Fetch is stubbed; the
// module's poll is driven by awaiting queued microtasks + the exposed timer.
import { test, expect, afterEach } from "bun:test"
import { Window } from "happy-dom"
import { mountReportsPanel } from "../src/ui/public/reportsPanel.js"

const realFetch = globalThis.fetch
afterEach(() => {
  ;(globalThis as any).fetch = realFetch
})

function setupDom() {
  const window = new Window()
  ;(globalThis as any).document = window.document
  ;(globalThis as any).Event = window.Event
  const doc = window.document
  const canvas = doc.createElement("div")
  canvas.id = "canvas"
  doc.body.appendChild(canvas)
  const click = (el: any) => el.dispatchEvent(new window.Event("click"))
  return { doc, canvas, click, window }
}

type Reports = { runId: string; mtime: string }[]
function stubFetch(state: { reports: Reports; bodies?: Record<string, string> }) {
  const calls: string[] = []
  ;(globalThis as any).fetch = async (url: string) => {
    calls.push(url)
    if (url.endsWith("/reports")) return { ok: true, status: 200, json: async () => ({ reports: state.reports }) }
    const m = /\/reports\/([^/?]+)$/.exec(url)
    if (m && state.bodies?.[m[1]] !== undefined) {
      return { ok: true, status: 200, json: async () => ({ runId: m[1], markdown: state.bodies![m[1]] }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return calls
}

const api = (p: string) => `/api/charts/demo${p}`
const settle = () => new Promise((r) => setTimeout(r, 10))

test("no reports → no DOM at all; a report landing on a later tick mounts the panel", async () => {
  const { doc } = setupDom()
  const state = { reports: [] as Reports }
  stubFetch(state)
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelector(".reportspanel")).toBeNull()
  // A run drains while the tab is open: next poll tick must surface it.
  state.reports = [{ runId: "abc", mtime: "2026-07-04T12:00:00.000Z" }]
  await new Promise((r) => setTimeout(r, 80)) // a couple of poll periods
  expect(doc.querySelector(".reportspanel")).not.toBeNull()
  expect(doc.querySelector(".rpcount")?.textContent).toBe("1")
  unmount()
})

test("rows render newest-first capped at 20; click-through renders escaped markdown", async () => {
  const { doc, click } = setupDom()
  const reports: Reports = []
  for (let i = 0; i < 25; i++) {
    reports.push({ runId: `r${String(i).padStart(2, "0")}`, mtime: `2026-07-04T12:${String(59 - i).padStart(2, "0")}:00.000Z` })
  }
  stubFetch({ reports, bodies: { r00: "# heading\n<script>alert(1)</script>" } })
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle()
  const rows = doc.querySelectorAll(".rprow")
  expect(rows.length).toBe(20) // capped
  expect((rows[0] as any).dataset.run).toBe("r00") // list order preserved (server sends newest first)
  click(rows[0])
  await settle()
  const docEl = doc.querySelector(".rpdoc")
  expect(docEl).not.toBeNull()
  expect(docEl!.innerHTML).toContain("<h1")
  expect(docEl!.innerHTML).not.toContain("<script>") // escape-first markdown stays inert
  unmount()
})

test("unmount stops the poller and removes the DOM", async () => {
  const { doc } = setupDom()
  const state = { reports: [{ runId: "abc", mtime: "2026-07-04T12:00:00.000Z" }] }
  const calls = stubFetch(state)
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelector(".reportspanel")).not.toBeNull()
  unmount()
  expect(doc.querySelector(".reportspanel")).toBeNull()
  const after = calls.length
  await new Promise((r) => setTimeout(r, 80))
  expect(calls.length).toBe(after) // no ticks after unmount — hidden pollers are the bug
})

test("REGRESSION (Tinstar proxy): the panel emits no root-relative href/src", async () => {
  const { doc } = setupDom()
  stubFetch({ reports: [{ runId: "abc", mtime: "2026-07-04T12:00:00.000Z" }] })
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle()
  const html = doc.querySelector(".reportspanel")!.innerHTML
  expect(html).not.toMatch(/(href|src)="\//)
  unmount()
})

test("REGRESSION (zombie DOM): a tick resolving after unmount must not resurrect the panel", async () => {
  const { doc } = setupDom()
  let release!: (v: unknown) => void
  const gate = new Promise((r) => { release = r })
  ;(globalThis as any).fetch = async () => {
    await gate
    return { ok: true, status: 200, json: async () => ({ reports: [{ runId: "abc", mtime: "2026-07-04T12:00:00.000Z" }] }) }
  }
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle() // first tick awaiting the gated fetch
  unmount()
  release({})
  await settle()
  expect(doc.querySelector(".reportspanel")).toBeNull()
})

test("a list that shrinks to empty clears stale rows instead of latching them", async () => {
  const { doc } = setupDom()
  const state = { reports: [{ runId: "abc", mtime: "2026-07-04T12:00:00.000Z" }] }
  stubFetch(state)
  const { unmount } = mountReportsPanel({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelectorAll(".rprow").length).toBe(1)
  state.reports = [] // purge while the tab is open
  await new Promise((r) => setTimeout(r, 80))
  expect(doc.querySelectorAll(".rprow").length).toBe(0)
  expect(doc.querySelector(".rpcount")?.textContent).toBe("0")
  unmount()
})
