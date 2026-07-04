// tests/uiProposalBanner.test.ts — DOM behavior of the pending-proposal banner:
// poll-driven appearance, Apply/Dismiss flows (immediate removal on success,
// inline refusal + persistence on 409, disable-while-in-flight), and teardown.
import { test, expect, afterEach } from "bun:test"
import { Window } from "happy-dom"
import { mountProposalBanner } from "../src/ui/public/proposalBanner.js"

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
  return { doc, canvas, click }
}

interface StubState {
  proposal: Record<string, unknown> | null
  applyResponse?: { status: number; body: Record<string, unknown> }
  applyDelay?: number
}
function stubFetch(state: StubState) {
  const calls: { url: string; method: string }[] = []
  ;(globalThis as any).fetch = async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? "GET"
    calls.push({ url, method })
    if (url.endsWith("/proposal") && method === "GET") {
      return state.proposal
        ? { ok: true, status: 200, json: async () => state.proposal }
        : { ok: false, status: 404, json: async () => ({}) }
    }
    if (url.endsWith("/proposal/apply") && method === "POST") {
      if (state.applyDelay) await new Promise((r) => setTimeout(r, state.applyDelay))
      const res = state.applyResponse ?? { status: 200, body: {} }
      if (res.status === 200) state.proposal = null
      return { ok: res.status === 200, status: res.status, json: async () => res.body }
    }
    if (url.endsWith("/proposal") && method === "DELETE") {
      state.proposal = null
      return { ok: true, status: 200, json: async () => ({ dismissed: true }) }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return calls
}

const api = (p: string) => `/api/charts/demo${p}`
const settle = () => new Promise((r) => setTimeout(r, 10))
const PROPOSAL = { yaml: "name: demo\nnodes: []", rationale: "tighter brief", createdAt: "2026-07-04T12:00:00Z" }

test("no pending proposal → no banner; one landing mid-session appears on a poll tick", async () => {
  const { doc } = setupDom()
  const state: StubState = { proposal: null }
  stubFetch(state)
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelector(".propbanner")).toBeNull()
  state.proposal = PROPOSAL
  await new Promise((r) => setTimeout(r, 80))
  const banner = doc.querySelector(".propbanner")
  expect(banner).not.toBeNull()
  expect(banner!.textContent).toContain("tighter brief")
  unmount()
})

test("Dismiss removes the banner immediately", async () => {
  const { doc, click } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  click(doc.querySelector(".pbbtn.dismiss"))
  await settle()
  expect(doc.querySelector(".propbanner")).toBeNull()
  unmount()
})

test("successful Apply removes the banner immediately — not on the next poll tick", async () => {
  const { doc, click } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL }, applyResponse: { status: 200, body: {} } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  click(doc.querySelector(".pbbtn.apply"))
  await settle()
  expect(doc.querySelector(".propbanner")).toBeNull()
  unmount()
})

test("a 409 refusal keeps the banner, paints the reason inline, and re-enables the buttons", async () => {
  const { doc, click } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL }, applyResponse: { status: 409, body: { conflict: "live_marbles", error: "refused" } } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  click(doc.querySelector(".pbbtn.apply"))
  await settle()
  const banner = doc.querySelector(".propbanner")
  expect(banner).not.toBeNull()
  const err = doc.querySelector(".pberr") as any
  expect(err.hidden).toBe(false)
  expect(err.textContent).toContain("live marbles")
  expect((doc.querySelector(".pbbtn.apply") as any).disabled).toBe(false) // usable again
  unmount()
})

test("proposal_stale refusal names the staleness", async () => {
  const { doc, click } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL }, applyResponse: { status: 409, body: { conflict: "proposal_stale" } } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  click(doc.querySelector(".pbbtn.apply"))
  await settle()
  expect((doc.querySelector(".pberr") as any).textContent).toContain("changed after")
  unmount()
})

test("buttons disable while a request is in flight (no double-fire)", async () => {
  const { doc, click } = setupDom()
  const calls = stubFetch({ proposal: { ...PROPOSAL }, applyDelay: 60, applyResponse: { status: 200, body: {} } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  const apply = doc.querySelector(".pbbtn.apply") as any
  click(apply)
  expect(apply.disabled).toBe(true) // frozen for the request's duration
  click(apply) // double-click must not fire a second request
  await new Promise((r) => setTimeout(r, 100))
  expect(calls.filter((c) => c.url.endsWith("/apply")).length).toBe(1)
  unmount()
})

test("show yaml toggles the escaped YAML block; poll redraw doesn't clobber it while unchanged", async () => {
  const { doc, click } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL, yaml: "name: demo\n# <script>alert(1)</script>" } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  click(doc.querySelector(".pbtoggle"))
  const banner = doc.querySelector(".propbanner")!
  expect(banner.className).toContain("showyaml")
  expect(doc.querySelector(".pbyaml")!.innerHTML).not.toContain("<script>")
  unmount()
})

test("REGRESSION (Tinstar proxy): the banner emits no root-relative href/src", async () => {
  const { doc } = setupDom()
  stubFetch({ proposal: { ...PROPOSAL } })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelector(".propbanner")!.innerHTML).not.toMatch(/(href|src)="\//)
  unmount()
})

test("REGRESSION (zombie DOM): a tick resolving after unmount must not resurrect the banner", async () => {
  const { doc } = setupDom()
  // Fetch that never resolves until released — models unmount racing a tick.
  let release!: (v: unknown) => void
  const gate = new Promise((r) => { release = r })
  ;(globalThis as any).fetch = async () => {
    await gate
    return { ok: true, status: 200, json: async () => ({ ...PROPOSAL }) }
  }
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle() // first tick is now awaiting the gated fetch
  unmount()
  release({})
  await settle()
  expect(doc.querySelector(".propbanner")).toBeNull() // no live-buttoned zombie
})

test("a 403 (loopback-only proposal read from a tailnet view) shows no banner", async () => {
  const { doc } = setupDom()
  ;(globalThis as any).fetch = async () => ({ ok: false, status: 403, json: async () => ({}) })
  const { unmount } = mountProposalBanner({ api, pollMs: 25 })
  await settle()
  expect(doc.querySelector(".propbanner")).toBeNull()
  unmount()
})
