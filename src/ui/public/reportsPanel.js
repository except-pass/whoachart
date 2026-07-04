// Run-reports panel (supervised runs): lists the per-run markdown reports the
// supervisor agent files at retro time, newest first, with click-to-read.
// Self-contained like lintPanel: injects its own DOM + <style>, never edits the
// page shell. Unlike lintPanel it POLLS — the whole point is that a report
// lands while nobody is watching (an overnight run), so a fetch-at-mount-only
// panel would defeat the feature. Data rides root-relative fetch (Tinstar's
// widget proxy shims fetch — the proxy-safe data path, same as app.js/collection);
// the panel emits no href/src, so the root-relative-URL proxy escape can't bite.
import { escHtml } from "./helpers.js"
import { renderMarkdown } from "./markdown.js"

const STYLE_ID = "reportspanel-style"
const DEFAULT_POLL_MS = 5000
// Render cap: high-frequency charts accumulate one report per run forever; the
// panel shows the newest slice (mirroring the dead-letter tray's cap) and older
// runs stay reachable via the API.
const MAX_ROWS = 20

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return
  const s = document.createElement("style")
  s.id = STYLE_ID
  s.textContent = `
.reportspanel{position:absolute;top:12px;right:12px;z-index:35;width:300px;max-width:calc(100% - 24px);
  background:var(--panel,#0e141d);border:1px solid #16324a;border-radius:9px;
  font-family:system-ui,sans-serif;box-shadow:0 6px 22px rgba(0,0,0,.45)}
.reportspanel.hidden{display:none}
.reportspanel .rph{display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:pointer;
  font-size:11px;letter-spacing:.5px;text-transform:uppercase;color:var(--cyan,#00f0ff);font-weight:600}
.reportspanel .rph .rpcount{font:11px monospace;color:var(--dim,#5d6b7a);font-weight:400;text-transform:none}
.reportspanel .rpcaret{transition:transform .15s ease;display:inline-block;color:var(--dim,#5d6b7a)}
.reportspanel.collapsed .rpcaret{transform:rotate(-90deg)}
.reportspanel.collapsed .rpbody{display:none}
.reportspanel .rpbody{max-height:340px;overflow:auto;border-top:1px solid #1c2531}
.reportspanel .rprow{padding:6px 10px;font-size:11.5px;color:var(--ink,#c9d6e3);cursor:pointer;
  border-bottom:1px dashed #18222d;display:flex;gap:8px;align-items:baseline}
.reportspanel .rprow:hover{background:#13202c}
.reportspanel .rprun{font:11px monospace;color:var(--cyan,#00f0ff)}
.reportspanel .rptime{margin-left:auto;font:10px monospace;color:var(--dim,#5d6b7a)}
.reportspanel .rpdoc{padding:8px 12px;border-top:1px solid #1c2531;font-size:12px;line-height:1.55;
  color:var(--ink,#c9d6e3);max-height:300px;overflow:auto;word-break:break-word}
.reportspanel .rpdoc pre{overflow-x:auto;background:#0a0f16;padding:6px;border-radius:6px}
.reportspanel .rpback{display:inline-block;margin:6px 10px 2px;font-size:11px;color:var(--dim,#5d6b7a);cursor:pointer}
.reportspanel .rpback:hover{color:var(--ink,#c9d6e3)}
`
  document.head.appendChild(s)
}

// Mount the reports panel. `api(path)` builds the chart-scoped API URL (the
// app's existing helper); `pollMs` is injectable so tests don't burn real
// seconds waiting for a tick. Returns { unmount } — closing the page/panel
// must stop the poll (a hidden poller ticking forever is the tiled-iframes bug).
export function mountReportsPanel({ host, api, pollMs = DEFAULT_POLL_MS } = {}) {
  const mount = host || document.getElementById("canvas") || document.body
  let panel = null
  let listEl = null
  let disposed = false
  let reports = []
  let open = null // runId currently expanded, or null for the list
  let openSeq = 0 // per-click token: a slower stale fetch must not win over a later click

  function ensurePanel() {
    if (panel) return
    injectStyles()
    panel = document.createElement("div")
    panel.className = "reportspanel collapsed" // collapsed by default — glanceable, not shouty
    panel.innerHTML =
      `<div class="rph"><span class="rpcaret">▼</span><span>run reports</span>` +
      `<span class="rpcount"></span></div><div class="rpbody"></div>`
    panel.querySelector(".rph").addEventListener("click", () => panel.classList.toggle("collapsed"))
    listEl = panel.querySelector(".rpbody")
    mount.appendChild(panel)
  }

  function renderList() {
    if (!panel) return
    panel.querySelector(".rpcount").textContent = String(reports.length)
    if (open !== null) return // reading a report — don't clobber it with a poll redraw
    listEl.innerHTML = reports
      .slice(0, MAX_ROWS)
      .map(
        (r) =>
          `<div class="rprow" data-run="${escHtml(r.runId)}">` +
          `<span class="rprun">run ${escHtml(r.runId)}</span>` +
          `<span class="rptime">${escHtml(r.mtime.slice(0, 16).replace("T", " "))}</span></div>`,
      )
      .join("")
    for (const row of listEl.querySelectorAll(".rprow")) {
      row.addEventListener("click", () => openReport(row.dataset.run))
    }
  }

  async function openReport(runId) {
    const seq = ++openSeq
    try {
      const res = await fetch(api(`/reports/${encodeURIComponent(runId)}`), { cache: "no-store" })
      // A later click (or unmount) supersedes this response — last CLICK wins,
      // not last-resolved.
      if (disposed || seq !== openSeq || !res.ok) return
      const body = await res.json()
      if (disposed || seq !== openSeq) return
      open = runId
      // renderMarkdown is escape-first — agent-authored markdown stays inert.
      listEl.innerHTML =
        `<span class="rpback">← all reports</span>` +
        `<div class="rpdoc">${renderMarkdown(body.markdown)}</div>`
      listEl.querySelector(".rpback").addEventListener("click", () => {
        open = null
        renderList()
      })
    } catch {
      /* transient fetch failure: stay on the list */
    }
  }

  async function tick() {
    if (disposed) return
    try {
      const res = await fetch(api(`/reports`), { cache: "no-store" })
      // Unmount can land while the fetch was in flight — mutating the DOM now
      // would resurrect a ghost panel nothing will ever clean up.
      if (disposed || !res.ok) return
      const body = await res.json()
      if (disposed) return
      reports = Array.isArray(body.reports) ? body.reports : []
      if (reports.length) ensurePanel() // born lazily: no reports → no DOM at all
      // Re-render even when the list SHRANK to empty (purge with the tab open):
      // an existing panel must not latch stale rows.
      if (panel) renderList()
    } catch {
      /* daemon briefly unreachable — keep the last render */
    }
  }

  // Chained poll (not setInterval): a slow response must not overlap the next
  // tick and paint frames out of order. First tick immediately.
  let timer = null
  const loop = () => {
    void tick().finally(() => {
      if (!disposed) timer = setTimeout(loop, pollMs)
    })
  }
  loop()

  return {
    unmount() {
      disposed = true
      if (timer) clearTimeout(timer)
      if (panel) panel.remove()
      panel = null
    },
  }
}
