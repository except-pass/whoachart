// Pending-proposal banner (supervised runs): when the supervisor agent files a
// chart-improvement proposal, this surfaces it as a full-width bar across the
// TOP of the canvas — deliberately heavier than the corner-panel treatment used
// for advisory lint findings, because a proposal is ACTIONABLE (Apply/Dismiss),
// not informational. Self-contained (own DOM + <style>); polls on its own
// chained timer and rebuilds from the latest server state on each tick, so a
// proposal landing mid-session appears without a reload. Data rides
// root-relative fetch (proxy-safe — Tinstar shims fetch); no href/src emitted.
import { escHtml } from "./helpers.js"

const STYLE_ID = "proposalbanner-style"
const DEFAULT_POLL_MS = 5000

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return
  const s = document.createElement("style")
  s.id = STYLE_ID
  s.textContent = `
.propbanner{position:absolute;top:0;left:0;right:0;z-index:40;
  background:linear-gradient(180deg,#132a1c,#0e141d);border-bottom:1px solid #2f6b3a;
  font-family:system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4);padding:8px 14px}
.propbanner .pbrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.propbanner .pbtag{font-size:10px;letter-spacing:.6px;text-transform:uppercase;font-weight:700;
  color:#4ade80;border:1px solid #2f6b3a;border-radius:5px;padding:2px 6px;flex:0 0 auto}
.propbanner .pbrationale{flex:1 1 300px;font-size:12px;line-height:1.5;color:var(--ink,#c9d6e3)}
.propbanner .pbbtn{flex:0 0 auto;font:600 11px system-ui;border-radius:6px;padding:5px 12px;cursor:pointer;
  border:1px solid #2f6b3a;background:#173523;color:#4ade80}
.propbanner .pbbtn:hover{background:#1d4530}
.propbanner .pbbtn.dismiss{border-color:#333f4d;background:transparent;color:var(--dim,#5d6b7a)}
.propbanner .pbbtn.dismiss:hover{color:var(--ink,#c9d6e3)}
.propbanner .pbbtn:disabled{opacity:.45;cursor:default}
.propbanner .pbtoggle{flex:0 0 auto;font-size:11px;color:var(--dim,#5d6b7a);cursor:pointer}
.propbanner .pbtoggle:hover{color:var(--ink,#c9d6e3)}
.propbanner .pbyaml{display:none;margin:8px 0 2px;max-height:260px;overflow:auto;
  background:#0a0f16;border:1px solid #1c2531;border-radius:6px;padding:8px;
  font:11px/1.5 monospace;color:var(--ink,#c9d6e3);white-space:pre}
.propbanner.showyaml .pbyaml{display:block}
.propbanner .pberr{margin-top:6px;font-size:11.5px;color:var(--amber,#f59e0b)}
`
  document.head.appendChild(s)
}

// Mount the proposal banner. `api(path)` builds the chart-scoped API URL;
// `pollMs` is injectable so tests don't burn real seconds per tick.
// Returns { unmount } — the poll must die with the view.
export function mountProposalBanner({ host, api, pollMs = DEFAULT_POLL_MS } = {}) {
  const mount = host || document.getElementById("canvas") || document.body
  let banner = null
  let disposed = false
  let inFlight = false // Apply/Dismiss request running — freeze rebuilds + buttons
  let shownCreatedAt = null // rebuild only when the proposal actually changed

  function remove() {
    if (banner) banner.remove()
    banner = null
    shownCreatedAt = null
  }

  function render(prop) {
    injectStyles()
    remove()
    banner = document.createElement("div")
    banner.className = "propbanner"
    banner.innerHTML =
      `<div class="pbrow">` +
      `<span class="pbtag">proposed chart change</span>` +
      `<span class="pbrationale">${escHtml(prop.rationale || "(no rationale given)")}</span>` +
      `<span class="pbtoggle">show yaml</span>` +
      `<button class="pbbtn apply">Apply</button>` +
      `<button class="pbbtn dismiss">Dismiss</button>` +
      `</div>` +
      `<div class="pbyaml">${escHtml(prop.yaml || "")}</div>` +
      `<div class="pberr" hidden></div>`
    banner.querySelector(".pbtoggle").addEventListener("click", () => {
      banner.classList.toggle("showyaml")
      banner.querySelector(".pbtoggle").textContent = banner.classList.contains("showyaml") ? "hide yaml" : "show yaml"
    })
    banner.querySelector(".apply").addEventListener("click", () => act("apply"))
    banner.querySelector(".dismiss").addEventListener("click", () => act("dismiss"))
    mount.appendChild(banner)
    shownCreatedAt = prop.createdAt ?? "unknown"
  }

  function setBusy(busy) {
    if (!banner) return
    // Same rule as the modal submit: no concurrent requests — a double-click on
    // Apply must not fire twice, and error painting must not interleave.
    for (const b of banner.querySelectorAll(".pbbtn")) b.disabled = busy
  }

  async function act(kind) {
    if (inFlight || !banner || disposed) return
    inFlight = true
    setBusy(true)
    const errEl = banner.querySelector(".pberr")
    errEl.hidden = true
    try {
      const res = await fetch(api(`/proposal${kind === "apply" ? "/apply" : ""}`), {
        method: kind === "apply" ? "POST" : "DELETE",
      })
      // The view can unmount while the request is in flight — errEl/banner are
      // detached then, and painting them would resurrect zombie DOM.
      if (disposed) return
      if (res.ok) {
        // Success: the proposal is gone server-side — drop the banner NOW, not
        // on the next poll tick (a stale-looking banner reads as a failed click).
        remove()
        return
      }
      const body = await res.json().catch(() => ({}))
      // 409s (live_marbles / proposal_stale) are refusals, not failures: the
      // proposal stays pending, so the banner stays with the reason inline.
      errEl.textContent =
        body.conflict === "live_marbles"
          ? "Refused: the chart has live marbles — try again once the run drains."
          : body.conflict === "proposal_stale"
            ? "Refused: the chart changed after this proposal was written — review it against the current YAML."
            : res.status === 403
              ? "Applying a proposal requires a loopback connection to the daemon (it installs code) — open this chart from the host, not over the tailnet."
              : `Failed: ${body.error || res.status}`
      errEl.hidden = false
      setBusy(false)
    } catch {
      if (disposed) return
      errEl.textContent = "Failed: daemon unreachable"
      errEl.hidden = false
      setBusy(false)
    } finally {
      inFlight = false
    }
  }

  async function tick() {
    if (inFlight || disposed) return // don't rebuild under the user's click (or after unmount)
    try {
      const res = await fetch(api(`/proposal`), { cache: "no-store" })
      // Re-check both after the await: unmount mid-fetch must not resurrect the
      // banner (with LIVE buttons — worse than a ghost), and an act() started
      // meanwhile owns the DOM until it settles.
      if (disposed || inFlight) return
      // 404 = no pending proposal; 403 = tailnet view (raw chart YAML is
      // loopback-only) — either way, nothing to show here.
      if (res.status === 404 || res.status === 403) {
        remove()
        return
      }
      if (!res.ok) return // transient: keep whatever is shown
      const prop = await res.json()
      if (disposed || inFlight) return
      const stamp = prop.createdAt ?? "unknown"
      // Rebuild-from-latest, but only on actual change — a redraw every tick
      // would eat the user's show-yaml toggle and error text.
      if (stamp !== shownCreatedAt) render(prop)
    } catch {
      /* daemon briefly unreachable — keep the last render */
    }
  }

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
      remove()
    },
  }
}
