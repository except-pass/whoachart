import { readdir } from "node:fs/promises"
import { join, isAbsolute } from "node:path"
import { Daemon } from "./daemon"
import { createControlApi } from "./controlApi"
import { TinstarClient } from "./tinstar"
import { DEFAULT_PORT } from "./cli"

async function resolveCharts(spec: string): Promise<string[]> {
  const entries = spec.split(",").map((s) => s.trim()).filter(Boolean)
  const out: string[] = []
  for (const e of entries) {
    if (e.endsWith(".yaml") || e.endsWith(".yml")) {
      out.push(isAbsolute(e) ? e : join(process.cwd(), e))
    } else {
      const dir = isAbsolute(e) ? e : join(process.cwd(), e)
      for (const f of await readdir(dir)) {
        if (f.endsWith(".yaml") || f.endsWith(".yml")) out.push(join(dir, f))
      }
    }
  }
  return out
}

// Auto-pickup of dropped chart files is ON by default — the whole point is that
// you never have to remember `whoachart reload`, and forgetting it fails SILENTLY
// (the chart simply never appears). Opt out with exactly WHOACHART_WATCH=0; any
// other value, including unset, watches. Kept a named seam rather than an inline
// env check so the default is pinned by a test — an accidental re-inversion here
// is invisible at runtime until someone drops a chart and it doesn't load.
export function shouldWatch(env: Record<string, string | undefined> = process.env): boolean {
  return env.WHOACHART_WATCH !== "0"
}

// The writable chart store is a single directory. Use WHOACHART_CHARTS_DIR when
// set; otherwise, if WHOACHART_CHARTS is a lone directory entry (the common
// case), that directory IS the store. A multi-entry / explicit-file spec has no
// single owning dir, so CRUD is disabled unless WHOACHART_CHARTS_DIR is given.
function resolveChartsDir(spec: string): string | undefined {
  if (process.env.WHOACHART_CHARTS_DIR) {
    const d = process.env.WHOACHART_CHARTS_DIR
    return isAbsolute(d) ? d : join(process.cwd(), d)
  }
  const entries = spec.split(",").map((s) => s.trim()).filter(Boolean)
  if (entries.length !== 1) return undefined
  const e = entries[0]
  if (e.endsWith(".yaml") || e.endsWith(".yml")) return undefined
  return isAbsolute(e) ? e : join(process.cwd(), e)
}

async function main(): Promise<void> {
  const chartsSpec = process.env.WHOACHART_CHARTS ?? "examples"
  const chartsDir = resolveChartsDir(chartsSpec)
  // Collections live in their own dir (a manifest in the chart dir would be
  // parsed as a chart at boot). Opt-in: unset → collections disabled (501).
  const collectionsDir = process.env.WHOACHART_COLLECTIONS_DIR
    ? (isAbsolute(process.env.WHOACHART_COLLECTIONS_DIR)
        ? process.env.WHOACHART_COLLECTIONS_DIR
        : join(process.cwd(), process.env.WHOACHART_COLLECTIONS_DIR))
    : undefined
  const storeDir = process.env.WHOACHART_STORE ?? join(process.cwd(), ".whoachart")
  const port = process.env.WHOACHART_PORT ? Number(process.env.WHOACHART_PORT) : DEFAULT_PORT
  const tinstarUrl = process.env.TINSTAR_URL ?? "http://localhost:5273"
  // The URL browsers use to reach this daemon. On a tailnet box set e.g.
  // WHOACHART_PUBLIC_URL=http://infrapoc.taile890bc.ts.net:5331 — Bun.serve
  // binds 0.0.0.0 by default, so no port forwarding is needed.
  const publicUrl = process.env.WHOACHART_PUBLIC_URL ?? `http://localhost:${port}`

  const charts = await resolveCharts(chartsSpec)
  const client = new TinstarClient(tinstarUrl)
  const daemon = new Daemon({
    charts,
    chartsDir,
    collectionsDir,
    storeDir,
    client,
    launcher: client,
    baseUrl: `http://localhost:${port}`,
    publicUrl,
    // When set (e.g. WHOACHART_SPACE=_testing), confine all browser widgets to
    // that Tinstar space and tear them down on shutdown — keeps dev/test noise
    // off the primary workspace.
    space: process.env.WHOACHART_SPACE || undefined,
    // Off by default: the daemon does NOT auto-place chart widgets on the canvas
    // at start (that piled up ghost widgets across restarts). Opt in with
    // WHOACHART_WIDGETS=1 — best paired with WHOACHART_SPACE so they tear down.
    autoWidgets: process.env.WHOACHART_WIDGETS === "1",
    // Supervisor sessions land in this Tinstar space (distinct from `space`,
    // which is widgets only). Unset → Tinstar's active space.
    agentSpace: process.env.WHOACHART_AGENT_SPACE || undefined,
  })
  await daemon.start()
  // The SINGLE graceful-shutdown handler, registered HERE (the production entry)
  // rather than inside Daemon.start(): tests boot many Daemons per process and
  // per-daemon process.once handlers would leak listeners. Always installed
  // (regardless of WHOACHART_SPACE, and regardless of whether the space
  // resolved) so run-supervisor sessions and any space-confined widgets are
  // always disposed on shutdown — bounded by the grace race so a hung Tinstar
  // can't block exit. (A stopped session keeps its name, so the next boot's
  // 409-reclaim or sweep finishes the job.)
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      console.log(`[whoachart] ${sig} — shutting down (run supervisors + widgets)`)
      const grace = new Promise((r) => setTimeout(r, 3000))
      void Promise.race([daemon.shutdown(), grace]).finally(() => process.exit(0))
    })
  }
  createControlApi(daemon, port)
  // Auto-pick-up of chart files dropped into the store dir (no restart), on by
  // default. Needs a writable store dir; a multi-entry / explicit-file
  // WHOACHART_CHARTS has no single owning dir, so we say so out loud rather than
  // let auto-pickup look armed when it isn't. The manual POST /api/charts/reload
  // is always available, watcher or not — but it is additive-only too: neither
  // path re-reads a chart that is already live. To change one, PUT it.
  if (shouldWatch()) {
    if (chartsDir) daemon.watchCharts()
    else console.log("[whoachart] chart auto-pickup off — no chart store dir (set WHOACHART_CHARTS_DIR)")
  }
  console.log(`[whoachart] daemon up on :${port} — charts: ${daemon.charts().join(", ") || "(none)"}`)
  for (const e of daemon.bootErrors) {
    console.error(`[whoachart] skipped invalid chart "${e.name}": ${e.error}`)
  }
  for (const name of daemon.charts()) console.log(`[whoachart]   ui: ${publicUrl}/ui/charts/${name}`)
  for (const name of daemon.collections()) console.log(`[whoachart]   collection: ${publicUrl}/ui/collections/${name}`)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[whoachart] failed to start: ${err}`)
    process.exit(1)
  })
}
