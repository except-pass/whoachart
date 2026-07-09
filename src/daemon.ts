import { readFile, unlink, mkdir, readdir, stat, rm } from "node:fs/promises"
import { watch } from "node:fs"
import { createHash } from "node:crypto"
import { join, basename, isAbsolute } from "node:path"
import { parseChart } from "./schema"
import { parseCollection } from "./collectionSchema"
import { ChartStore, ChartError, assertSafeChartName, atomicWrite, writeTarget } from "./chartStore"
import { CollectionStore } from "./collectionStore"
import { lintChart, type LintWarning } from "./lint"
import { registerBuiltins } from "./nodeTypes"
import { agentSchemaNode, makeAgentNode } from "./nodeTypes/agent"
import { hasNodeType, registerNodeType, type NodeType } from "./registry"
import { MarbleStore } from "./store"
import { Engine, newMarble, type EngineEvent } from "./engine"
import { ViewState, type ViewSnapshot } from "./view/viewState"
import { LogBuffer, type LogDelta } from "./view/logBuffer"
import { layoutChart, type Layout, type NodeBox } from "./view/layout"
import { now, deepMerge } from "./util"
import { Scheduler, realClock, type Clock } from "./scheduler"
import { RunSupervisorManager } from "./runSupervisor"
import { validateForm } from "./forms"
import type { CanvasControl, SessionLauncher, SpawnSessionOpts } from "./tinstar"
import { SpawnSessionError } from "./tinstar"
import type { Chart, ChartNode, ChartTrigger, Collection, FormField, HookEvent, Marble, PresentSpec } from "./types"

// One timestamped line per lifecycle event — the operator audit trail.
function logLine(chart: string, msg: string): void {
  console.log(`[whoachart] ${new Date().toISOString()} ${chart} ${msg}`)
}

function fmtEvent(e: EngineEvent): string {
  switch (e.type) {
    case "enter": return `enter marble=${e.marble} node=${e.node}`
    case "blocked": return `blocked marble=${e.marble} node=${e.node} (awaiting signal)`
    case "signaled": return `resumed marble=${e.marble} node=${e.node} next=${e.next ?? "-"}`
    case "traverse": return `traverse marble=${e.marble} ${e.from}->${e.to}${e.edge ? ` edge=${e.edge}` : ""}`
    case "end": return `end marble=${e.marble} node=${e.node} outcome=${e.outcome}`
    case "failed": return `FAILED marble=${e.marble} node=${e.node} error=${e.error.split("\n")[0]}`
    case "retried": return `retried marble=${e.marble} node=${e.node}`
  }
}

// Which node a lifecycle event belongs to in the per-node log feed. `traverse`
// carries from/to instead of a single node — attribute it to the node being left.
function eventNode(e: EngineEvent): string {
  return e.type === "traverse" ? e.from : e.node
}

function loggingLauncher(inner: SessionLauncher): SessionLauncher {
  return {
    async spawnSession(opts: SpawnSessionOpts) {
      const ref = await inner.spawnSession(opts)
      logLine("-", `session spawned name=${ref.name}`)
      return ref
    },
    async stopSession(name: string) {
      logLine("-", `session stopping name=${name}`)
      await inner.stopSession(name)
    },
    async deleteSession(name: string) {
      logLine("-", `session deleting name=${name}`)
      await inner.deleteSession(name)
    },
    async enterPrompt(name: string, text: string) {
      // No per-delivery log line — doorbells/heartbeats are frequent and the
      // run manager logs the interesting outcomes (drops, retro) itself.
      return inner.enterPrompt(name, text)
    },
  }
}

export interface DaemonOpts {
  // Explicit chart files/dirs to boot-load (existing behavior). May be empty when
  // the writable store dir is the sole source.
  charts?: string[]
  // Server-owned writable directory of chart *.yaml — the CRUD store. When set,
  // its charts are boot-loaded too and register/update/delete operate on it.
  chartsDir?: string
  // Server-owned directory of collection manifest *.yaml — the collection
  // registry. SEPARATE from chartsDir on purpose (a manifest in the chart dir
  // would be parsed as a chart at boot). Unset → collections disabled (501).
  collectionsDir?: string
  storeDir: string
  // Injectable clock for the trigger scheduler (FakeClock in tests). Defaults to
  // realClock (setTimeout).
  clock?: Clock
  // Tinstar space NAME for supervisor sessions (WHOACHART_AGENT_SPACE) — distinct
  // from `space` (widgets). Resolved to an id once at start; unset → active space.
  agentSpace?: string
  // Tinstar canvas controls (widget ensure + pan). FakeCanvas in tests.
  client: CanvasControl
  concurrency?: number
  // This daemon's own local base (agent signal URLs).
  baseUrl?: string
  // The URL browsers use to reach this daemon (tailnet hostname in prod).
  publicUrl?: string
  launcher?: SessionLauncher
  // Tinstar space NAME to confine this daemon's footprint to (WHOACHART_SPACE).
  // Unset → widgets land in Tinstar's active space (today's behavior). Set →
  // the space is resolved/created at start, every widget is placed there, the
  // id is exposed to shell nodes as WHOACHART_TINSTAR_SPACE, and the daemon
  // removes its widgets on SIGTERM/SIGINT.
  space?: string
  // Auto-place one Tinstar browser-widget per chart on the canvas at start
  // (WHOACHART_WIDGETS=1). Default OFF: the daemon serving a chart shouldn't
  // push it onto the canvas — charts reach the canvas via the Tinstar plugin's
  // chart-picker on demand. Left off, repeated/varied daemon launches used to
  // pile up ghost widgets (each a proxy target that ECONNREFUSEs when the
  // daemon is down). On → the ensure/teardown loop runs (sandbox IT relies on
  // it); pair with `space` so the footprint tears down cleanly on shutdown.
  autoWidgets?: boolean
}

interface ChartRuntime {
  chart: Chart
  engine: Engine
  store: MarbleStore
  view: ViewState
  logs: LogBuffer
  layout: Layout
  start: string
  // The chart definition file this runtime was loaded from. Update writes back
  // here (so boot-loaded charts stay authoritative); delete unlinks it.
  file: string
  // sha1 of `file` as it looked when this runtime was built. Pickup is
  // additive-only, so a rescan never re-reads a live chart — this lets it still
  // NOTICE that the file changed underneath and say so, instead of skipping in
  // silence. Empty when the file could not be read (unknown, never reported).
  sourceHash: string
}

// Hash a chart file for edit detection. Never throws: a missing/unreadable file
// yields "" (unknown), which callers treat as "cannot tell" rather than "changed".
async function hashFile(file: string): Promise<string> {
  try {
    return createHash("sha1").update(await readFile(file)).digest("hex")
  } catch {
    return ""
  }
}

// Marble statuses that block a destructive reload/delete: still in the system,
// pointing at a node id that the new chart must keep (reload) or that we'd strand
// (delete). Terminal marbles (done/failed) are inert and never block.
function isLive(m: Marble): boolean {
  return m.status === "queued" || m.status === "running" || m.status === "blocked"
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface SubmitOpts {
  context?: Record<string, unknown>
  workpiece?: string
  start?: string
}

export interface ChartDef {
  name: string
  start: string
  nodes: {
    id: string
    type: string
    name?: string
    decider?: "human" | "agent"
    // Human-readable docs (markdown) + external runbook link. Surfaced to
    // operators (drawer/hover) and to agents reading /def for procedure routing.
    description?: string
    doc?: string
    color?: string
    present?: PresentSpec[]
    stuck_after?: number
    timeout?: number
    retry?: { max: number }
    // The node's run code + lifecycle hooks, surfaced for the node inspector.
    // on_leave is the universal post-node shell hook; the type-specific code
    // (shell/decision on_enter, agent brief, api request) lives in `config`.
    on_leave?: string
    config: Record<string, unknown>
    form?: FormField[]
  }[]
  edges: { from: string; to: string; name?: string; default?: boolean; form?: FormField[] }[]
  layout: { boxes: Record<string, NodeBox>; width: number; height: number }
  // How the chart is driven (cron/interval/webhook). Surfaced so the UI and a
  // supervisor agent can see a chart's triggers, not just its topology.
  triggers?: ChartTrigger[]
  // Chart-level lifecycle hooks, surfaced as METADATA ONLY — the `run` command is
  // deliberately omitted (it can carry secrets, and /def is tailnet-reachable; same
  // trust surface that drives redactSecrets on node config).
  hooks?: { on: HookEvent; node?: string; edge?: string; timeout?: number }[]
  // Advisory static-analysis findings for the live chart, computed at request
  // time so a hot-reload (3a) re-lints. Separate top-level key — NOT folded into
  // nodes/edges — so the canvas (2b) and other /def consumers are undisturbed.
  lint: LintWarning[]
  // Supervised-runs config, surfaced so the UI and operators can see how a
  // chart is overseen. `brief` is a PRESENCE FLAG only — the text is omitted,
  // matching the hook `run` redaction above (free-text a chart owner may load
  // with operational specifics; /def is tailnet-reachable).
  supervisor?: { brief: true; events: HookEvent[]; heartbeat: string; improve: "propose" | "auto" | "off" }
}

// Live status of one collection member, composed for the index card. A member
// referencing a chart that is NOT currently loaded is `missing: true` with no
// counts — the collection describes charts, it does not load them, so an absent
// chart is a stale card, never an error (origin R4/R8). Counts are derived from
// the chart's existing ViewState snapshot — no new per-marble telemetry.
export interface MemberStatus {
  name: string
  missing: boolean
  inFlight?: number // live marbles (queued + running + blocked)
  blocked?: number // live marbles parked at a gate
  failed?: number // dead-lettered (errored) marbles
  ended?: number // marbles that reached an end node (success or rejection)
  // Best-effort recency hint: the outcome of the most recent terminal marble
  // the snapshot still remembers. null when nothing has ended yet. Precise
  // last-run timestamps are out of scope (the snapshot carries no end times).
  lastOutcome?: "done" | "failed" | null
}

// A collection's identity plus its members' live status, as served to the index.
export interface CollectionView {
  name: string
  title: string
  description: string
  members: MemberStatus[]
}

// Key names whose VALUES are masked before a node's config is shipped to the
// (tailnet-reachable) inspector. Keys stay visible — the inspector's job is to
// show what a node does — but credentials don't leave the daemon. Anything under
// a `headers` block is masked wholesale, since auth usually rides there.
const SECRET_KEY = /^(authorization|bearer|token|api[-_]?key|secret|password)$/i

function redactSecrets(value: unknown, underHeaders = false): unknown {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, underHeaders))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = underHeaders || SECRET_KEY.test(k) ? "***redacted***" : redactSecrets(v, k.toLowerCase() === "headers")
    }
    return out
  }
  return value
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function findStart(chart: Chart): string {
  const source = chart.nodes.find((n) => n.type === "source")
  if (source) return source.id
  const hasIncoming = new Set(chart.edges.map((e) => e.to))
  const root = chart.nodes.find((n) => !hasIncoming.has(n.id))
  return (root ?? chart.nodes[0]).id
}

export class Daemon {
  private runtimes = new Map<string, ChartRuntime>()
  // name -> on-disk hash we last warned about, so a rescan storm (one fs event per
  // save) logs the stale-chart notice once per distinct edit rather than per event.
  private staleWarned = new Map<string, string>()
  private launcher?: SessionLauncher
  // Wired once in start() and reused by every (re)built runtime so this daemon's
  // launcher/baseUrl never leak through the module-global registry.
  private nodeTypes!: Map<string, NodeType>
  private baseUrl!: string
  // Resolved id of opts.space (undefined when unset or unresolvable → fallback
  // to active-space placement). Widgets created with it; teardown keyed off the
  // tracked ids below.
  private spaceId?: string
  private createdWidgets: Array<{ chart: string; widgetId: string }> = []
  private chartStore?: ChartStore
  // Collection manifests, keyed by name. Each carries the file it was loaded
  // from so a future watch/reload can write back. Parallel to `runtimes` but a
  // separate concern: a collection only REFERENCES charts, it owns no runtime.
  private collectionRegistry = new Map<string, { collection: Collection; file: string }>()
  private collectionStore?: CollectionStore
  private scheduler!: Scheduler
  // Per-run background supervisor lifecycle (spawn on 0→1, doorbells,
  // heartbeat, retro-at-drain, reaper). Constructed in start() once the
  // launcher is wrapped; buildRuntime feeds it onChange/onHookEvent taps.
  private runManager!: RunSupervisorManager
  private agentSpaceId?: string
  // Charts that failed to parse/install at boot. Boot SKIPS a bad chart and
  // records it here rather than crashing the whole daemon (a single malformed
  // file must not take down every other chart). Inspect after start().
  readonly bootErrors: { name: string; error: string }[] = []
  // Serializes all chart-store mutations so two concurrent PUT/POST/DELETEs can't
  // interleave engine swaps. A rejected mutation must not wedge the chain.
  // TODO(perf): this is a single GLOBAL lock — a hung reload on one chart head-of-
  // line-blocks mutations on ALL charts for up to the stop() timeout. Bounded, so
  // not urgent; the fix is a per-chart lock (keyed map of promise chains).
  private mutex: Promise<unknown> = Promise.resolve()

  constructor(private opts: DaemonOpts) {}

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn)
    this.mutex = run.then(() => undefined, () => undefined)
    return run
  }

  private get publicUrl(): string {
    return this.opts.publicUrl ?? this.opts.baseUrl ?? "http://localhost:5330"
  }

  async start(): Promise<void> {
    if (!hasNodeType("end")) registerBuiltins()
    this.baseUrl = this.opts.baseUrl ?? "http://localhost:5330"
    this.scheduler = new Scheduler(this.opts.clock ?? realClock, (chart, err) =>
      logLine(chart, `trigger fire failed: ${errMsg(err)}`),
    )
    this.launcher = this.opts.launcher ? loggingLauncher(this.opts.launcher) : undefined
    this.runManager = new RunSupervisorManager({
      launcher: this.launcher,
      clock: this.opts.clock ?? realClock,
      // baseUrl (loopback), NOT publicUrl: the supervisor session's curl
      // commands run on the daemon's own host (Tinstar spawns tmux locally), and
      // its report/proposal writes are loopback-gated (writeGate). publicUrl is
      // for the widget/browser surface — a tailnet WHOACHART_PUBLIC_URL there
      // would source the agent's writes from the tailnet IP and 403 them. The
      // agent-node signal URL already uses baseUrl for the same reason. (A
      // genuinely remote-Tinstar split would need a write-scoped token seam —
      // the residual writeGate already reserves for it.)
      apiBase: this.baseUrl,
      // Lazy: agentSpaceId resolves later in start(), before any chart loads.
      spaceId: () => this.agentSpaceId,
      tinstarBase: process.env.TINSTAR_URL,
      log: logLine,
      // Boot-sweep source: session names known to Tinstar. getState is an
      // OPTIONAL CanvasControl capability — fakes without it skip the sweep.
      listSessions: async () => {
        const state = (await this.opts.client.getState?.()) ?? null
        if (!state) return null
        const sessions = (state as { sessions?: Array<{ name?: unknown }> }).sessions ?? []
        return sessions.map((s) => s?.name).filter((n): n is string => typeof n === "string")
      },
    })
    // Global registration is schema-only (for chart parsing/config validation);
    // the wired agent node is instance-scoped so this daemon's launcher/baseUrl
    // never leak to another Daemon in the same process via the module-global map.
    if (!hasNodeType("agent")) registerNodeType(agentSchemaNode)
    const launcher: SessionLauncher = this.launcher ?? {
      spawnSession: async () => { throw new Error("no session launcher configured (agent nodes need one)") },
      stopSession: async () => {},
      deleteSession: async () => {},
      enterPrompt: async () => false,
    }
    this.nodeTypes = new Map<string, NodeType>([
      ["agent", makeAgentNode(launcher, (m) => `${this.baseUrl}/api/charts/${m.chart}/marbles/${m.id}/signal`)],
    ])
    if (this.opts.chartsDir) this.chartStore = new ChartStore(this.opts.chartsDir)
    if (this.opts.collectionsDir) this.collectionStore = new CollectionStore(this.opts.collectionsDir)

    // Confine this daemon's canvas footprint to a named Tinstar space when
    // WHOACHART_SPACE is set. Resolve (creating if needed) ONCE so the 15s
    // widget loop stays a cheap POST. On failure, log and fall back to
    // active-space placement rather than crashing — isolation is best-effort.
    if (this.opts.space) {
      this.spaceId = (await this.opts.client.ensureSpace(this.opts.space)) ?? undefined
      if (this.spaceId) {
        // Expose to shell nodes (see buildEnv) so chart scripts can target the
        // same space; process-global because runShell reads from process.env.
        process.env.WHOACHART_TINSTAR_SPACE = this.spaceId
        logLine("daemon", `confining widgets to space "${this.opts.space}" (${this.spaceId})`)
        // Signal teardown is NOT registered here — main.ts owns the single
        // always-installed handler and calls shutdown() (which tears down these
        // widgets too). Registering a second handler here regressed the
        // space-resolution-FAILED path to zero handlers.
      } else {
        // Clear any stale value (e.g. a prior daemon in this process) so the
        // fallback path can't leak another run's space id to shell nodes.
        delete process.env.WHOACHART_TINSTAR_SPACE
        logLine("daemon", `could not resolve space "${this.opts.space}" — widgets fall back to the active space`)
      }
    }

    // Resolve the supervisor-session space once (best-effort; unset/unresolvable
    // → sessions land in Tinstar's active space).
    if (this.opts.agentSpace) {
      this.agentSpaceId = (await this.opts.client.ensureSpace(this.opts.agentSpace)) ?? undefined
    }

    // Explicit boot-load list (existing behavior). A malformed chart is skipped
    // and recorded (bootErrors) — one bad file must not crash the daemon.
    const attempted = new Set<string>() // names already boot-loaded (succeeded OR failed)
    for (const path of this.opts.charts ?? []) {
      const name = basename(path).replace(/\.ya?ml$/, "")
      attempted.add(name)
      await this.bootLoad(name, path)
    }
    // Store-dir charts (CRUD-managed). Skip names already ATTEMPTED above — keying
    // on `runtimes` alone would re-load (and double-record in bootErrors) a chart
    // that's in both the explicit list and the store dir but FAILED to install,
    // since a failed bootLoad leaves no runtime entry. The common default has the
    // dir overlap the explicit list, so a single malformed file hits both loops.
    if (this.chartStore) {
      for (const name of await this.chartStore.listNames()) {
        if (this.runtimes.has(name) || attempted.has(name)) continue
        const file = await this.chartStore.resolvePath(name) // honor a legacy .yml
        await this.bootLoad(name, file)
      }
    }
    // Collection manifests (the registry). A bad manifest is isolated into
    // bootErrors exactly like a bad chart — one malformed file must not sink the
    // others, and definitely must not crash the daemon.
    if (this.collectionStore) {
      for (const name of await this.collectionStore.listNames()) {
        const file = await this.collectionStore.resolvePath(name)
        await this.bootLoadCollection(name, file)
      }
    }
    // Sweep run-supervisor sessions stranded by a prior daemon life (crash
    // between drain and reaper — timers died with the process, and background
    // sessions are invisible, so nothing else ever collects them). Best-effort,
    // off the boot critical path.
    void this.runManager.sweepStale().catch(() => {})
  }

  // Shutdown seam for the production entry (main.ts registers ONE SIGTERM/SIGINT
  // handler around this) and for tests: stop every run supervisor session AND
  // tear down any space-confined widgets. Registering signal handlers HERE would
  // leak listeners across the many Daemons a test process boots, so the caller
  // owns signal wiring — a single owner, always installed, disposes both.
  // teardownWidgets no-ops when no widgets were created (unset space).
  shutdown(): Promise<void> {
    return Promise.allSettled([this.runManager.disposeAll(), this.teardownWidgets()]).then(() => {})
  }

  // Narrower seam kept for tests that only exercise run-supervisor disposal.
  disposeRunSupervisors(): Promise<void> {
    return this.runManager.disposeAll()
  }

  // Parse + register one collection manifest at boot, isolating failure: a bad
  // file is recorded in bootErrors (namespaced so a collection and a chart of
  // the same name don't look like one error) instead of crashing start().
  private async bootLoadCollection(name: string, file: string): Promise<void> {
    try {
      const collection = parseCollection(await readFile(file, "utf8"))
      this.collectionRegistry.set(collection.name, { collection, file })
    } catch (err) {
      const error = errMsg(err)
      this.bootErrors.push({ name: `collection:${name}`, error })
      logLine(`collection:${name}`, `boot-load skipped (invalid manifest): ${error}`)
    }
  }

  // Parse + install one chart at boot, isolating failure: a bad file is logged
  // and recorded in bootErrors instead of bubbling up and crashing start().
  private async bootLoad(name: string, file: string): Promise<void> {
    try {
      const chart = parseChart(await readFile(file, "utf8"))
      await this.installRuntime(chart, file)
    } catch (err) {
      const error = errMsg(err)
      this.bootErrors.push({ name, error })
      logLine(name, `boot-load skipped (invalid chart): ${error}`)
    }
  }

  // Build a chart's full runtime (marble store + engine + live view + log buffer
  // + layout) and resume its persisted marbles. Reused by boot, register, and
  // hot-reload — disk is authoritative, so resume() rehydrates in-flight marbles.
  private async buildRuntime(chart: Chart, file: string): Promise<ChartRuntime> {
    const store = new MarbleStore(join(this.opts.storeDir, chart.name))
    await store.init()
    const view = new ViewState(chart)
    const logs = new LogBuffer()
    const engine = new Engine({
      chart,
      store,
      concurrency: this.opts.concurrency,
      nodeTypes: this.nodeTypes,
      onChange: (m) => {
        view.apply(m)
        // Run-supervisor status tap. onChange (not onEvent) because submit()
        // fires no event — 0→1 detection needs the persist stream. Guarded:
        // persist() calls this on the marble critical path, and a throw from
        // supervisor BOOKKEEPING would ride step()'s catch and mark a real
        // marble failed (same rule as the onHookEvent guard in fireHooks).
        try {
          this.runManager.onChange(chart.name, m)
        } catch (err) {
          logLine(chart.name, `run-supervisor onChange tap failed: ${String(err).split("\n")[0]}`)
        }
      },
      onEvent: (e) => {
        logLine(chart.name, fmtEvent(e))
        // Lifecycle events join the per-node feed so even no-stdout nodes
        // (human/agent/end) show a meaningful timeline in the inspector.
        logs.append({ marble: e.marble, node: eventNode(e), stream: "event", line: fmtEvent(e), ts: now() })
      },
      // Wired ONLY for supervised charts: the engine observer structuredClones
      // the marble on every hook-vocabulary event BEFORE any filtering, so an
      // unsupervised chart would pay the clone for nothing. A supervisor added
      // by hot-reload still attaches — updateChart rebuilds the runtime.
      onHookEvent: chart.supervisor
        ? (event, marble, node) => this.runManager.onHookEvent(chart.name, event, marble, node)
        : undefined,
      onLog: (x) => logs.append({ ...x, ts: now() }),
    })
    const marbles = await store.all()
    view.seed(marbles)
    // Seed the run manager BEFORE resume(): resumed marbles stream onChange
    // immediately, and an unseeded tally would double-count the first
    // transition (double-spawn) or corrupt the drain arithmetic.
    this.runManager.attach(chart, marbles)
    await engine.resume()
    // Hash AFTER any caller write-back (updateChart writes the file, then rebuilds),
    // so a freshly reloaded runtime never looks stale against its own file.
    const sourceHash = await hashFile(file)
    return { chart, engine, store, view, logs, layout: layoutChart(chart), start: findStart(chart), file, sourceHash }
  }

  private async installRuntime(chart: Chart, file: string): Promise<ChartRuntime> {
    const rt = await this.buildRuntime(chart, file)
    this.runtimes.set(chart.name, rt)
    // Off by default — serving a chart doesn't mean shoving it onto the canvas.
    if (this.opts.autoWidgets) this.ensureWidgetLoop(chart)
    this.armTriggers(chart)
    return rt
  }

  // (Re)arm a chart's time-based triggers. Idempotent: arm() disarms first, so
  // this is safe to call on both install and hot-reload.
  private armTriggers(chart: Chart): void {
    this.scheduler.arm(chart.name, chart.triggers ?? [], (t) => this.fireTrigger(chart.name, t))
  }

  // A scheduled tick: submit a marble at the trigger's source with its static
  // context. Goes through submit() -> mutate(), so it serializes with reloads.
  private async fireTrigger(name: string, t: { start: string; context?: Record<string, unknown> }): Promise<void> {
    logLine(name, `trigger fired start=${t.start}`)
    await this.submit(name, { start: t.start, context: t.context ?? {} })
  }

  // Keep one Tinstar browser-widget per chart pointing at our UI. Tolerates
  // Tinstar being down: logs and retries on a timer, never crashes the daemon.
  private ensureWidgetLoop(chart: Chart, retryMs = 15_000): void {
    const url = `${this.publicUrl}/ui/charts/${chart.name}`
    const attempt = (): void => {
      // Bail if the chart was deleted (or replaced) while a retry was pending —
      // otherwise a deleted chart whose widget never landed retries forever,
      // logging under the dead name. The runtime map is the liveness source.
      if (!this.runtimes.has(chart.name)) return
      this.opts.client.ensureBrowserWidget({ url, title: `whoachart-${chart.name}`, spaceId: this.spaceId }).then(
        (res) => {
          // Track for SIGTERM teardown (no-op when no space is configured —
          // we only tear down in sandbox mode). Dedupe by widgetId so the 15s
          // retry can't accumulate duplicate teardown entries.
          if (this.spaceId && !this.createdWidgets.some((w) => w.widgetId === res.widgetId)) {
            this.createdWidgets.push({ chart: chart.name, widgetId: res.widgetId })
          }
          logLine(chart.name, `widget ensured url=${url}`)
        },
        (err) => {
          logLine(chart.name, `widget ensure failed (${String(err).split("\n")[0]}); retrying in ${retryMs / 1000}s`)
          const t = setTimeout(attempt, retryMs)
          ;(t as unknown as { unref?: () => void }).unref?.()
        },
      )
    }
    attempt()
  }

  // How many widgets this run is tracking for teardown (test/inspection seam).
  get trackedWidgetCount(): number {
    return this.createdWidgets.length
  }

  // Remove the browser widgets this run created (sandbox-space teardown).
  // Best-effort and time-bounded so shutdown can't hang on a slow Tinstar.
  // Returns the number of widgets it attempted to remove.
  async teardownWidgets(): Promise<number> {
    const widgets = this.createdWidgets.splice(0)
    if (!widgets.length) return 0
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(widgets.map((w) => this.opts.client.deleteBrowserWidget(w.widgetId).catch(() => false))),
      // Cleared on the fast path so a direct call (tests) doesn't dangle a 3s timer.
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000) }),
    ])
    if (timer) clearTimeout(timer)
    return widgets.length
  }

  charts(): string[] {
    return [...this.runtimes.keys()]
  }

  // Register a brand-new chart from YAML and bring it live (hot, no restart).
  // Rejects 409 if the name already exists. Serialized via mutate().
  async registerChart(yamlText: string): Promise<{ name: string; warnings: LintWarning[] }> {
    if (!this.chartStore) throw new ChartError("chart store not configured (set WHOACHART_CHARTS_DIR)", 501)
    return this.mutate(async () => {
      const chart = parseChart(yamlText) // schema/config errors → 400 (controlApi)
      assertSafeChartName(chart.name) // path-traversal guard before any fs op
      if (this.runtimes.has(chart.name) || (await this.chartStore!.exists(chart.name))) {
        throw new ChartError(`chart already exists: ${chart.name}`, 409)
      }
      const lint = lintChart(chart) // advisory static analysis (3b); never blocks register
      await this.chartStore!.write(chart.name, yamlText)
      await this.installRuntime(chart, this.chartStore!.path(chart.name))
      logLine(chart.name, "registered")
      return { name: chart.name, warnings: lint.warnings }
    })
  }

  // Register a chart that lives at an arbitrary path (register-by-reference): a
  // symlink into the store dir keeps it discoverable across restarts with no
  // side index. Loopback-only at the route (writeGate), like every chart write.
  async registerChartByPath(targetPath: string): Promise<{ name: string; warnings: LintWarning[] }> {
    if (!this.chartStore) throw new ChartError("chart store not configured (set WHOACHART_CHARTS_DIR)", 501)
    return this.mutate(async () => {
      const abs = isAbsolute(targetPath) ? targetPath : join(process.cwd(), targetPath)
      const chart = parseChart(await readFile(abs, "utf8")) // bad chart / ENOENT -> 400 (controlApi)
      assertSafeChartName(chart.name)
      if (this.runtimes.has(chart.name) || (await this.chartStore!.exists(chart.name))) {
        throw new ChartError(`chart already exists: ${chart.name}`, 409)
      }
      const lint = lintChart(chart)
      const linkPath = await this.chartStore!.link(chart.name, abs)
      await this.installRuntime(chart, linkPath)
      logLine(chart.name, `registered by reference -> ${abs}`)
      return { name: chart.name, warnings: lint.warnings }
    })
  }

  // Rescan the chart-store dir and bring live any *.yaml not already loaded —
  // the "I dropped a file in the dir" path, hot with no restart. Mirrors the
  // boot store-dir loop: additive-only (edits/deletes stay with update/delete),
  // skips names already live, and isolates a bad file so one malformed chart
  // can't sink the rescan. Serialized via mutate() like every other swap.
  async loadNewCharts(): Promise<{ loaded: string[]; skipped: string[]; errors: { name: string; error: string }[] }> {
    if (!this.chartStore) throw new ChartError("chart store not configured (set WHOACHART_CHARTS_DIR)", 501)
    return this.mutate(async () => {
      const loaded: string[] = []
      const skipped: string[] = []
      const errors: { name: string; error: string }[] = []
      for (const name of await this.chartStore!.listNames()) {
        const rt = this.runtimes.get(name)
        if (rt) {
          // Additive-only: a live chart is NEVER re-read, because an in-place edit
          // can strand marbles mid-flight (updateChart refuses with 409 instead).
          // That policy stays. What changes is the silence: an edited-but-skipped
          // chart used to be indistinguishable from "nothing to do", so a rescan
          // that ignored your change still reported success. Report it instead.
          skipped.push(...(await this.noteIfStale(name, rt)))
          continue
        }
        try {
          const file = await this.chartStore!.resolvePath(name) // honor a legacy .yml
          const chart = parseChart(await readFile(file, "utf8"))
          await this.installRuntime(chart, file)
          logLine(chart.name, "loaded (rescan)")
          loaded.push(chart.name)
        } catch (err) {
          errors.push({ name, error: errMsg(err) })
        }
      }
      return { loaded, skipped, errors }
    })
  }

  // Returns [name] when `name`'s store-dir file has changed since its runtime was
  // built, else []. Logs at most once per distinct on-disk content, so editing in a
  // loop (each save fires the watcher) does not spam the journal.
  //
  // Only compares against the file this runtime was actually loaded from. A chart
  // present in BOTH the explicit WHOACHART_CHARTS list and the store dir resolves to
  // two different paths; that is the double-load case, deliberately ignored, not an edit.
  private async noteIfStale(name: string, rt: ChartRuntime): Promise<string[]> {
    let file: string
    try {
      file = await this.chartStore!.resolvePath(name)
    } catch {
      return []
    }
    if (file !== rt.file) return []
    const onDisk = await hashFile(file)
    // "" = unreadable, and an empty stored hash means we never knew. Either way we
    // cannot claim it changed — stay quiet rather than cry wolf.
    if (!onDisk || !rt.sourceHash || onDisk === rt.sourceHash) {
      this.staleWarned.delete(name)
      return []
    }
    if (this.staleWarned.get(name) !== onDisk) {
      this.staleWarned.set(name, onDisk)
      logLine(name, `changed on disk — live definition UNCHANGED (pickup is additive-only). PUT /api/charts/${name} to hot-reload.`)
    }
    return [name]
  }

  // On by default (set WHOACHART_WATCH=0 to disable): auto-rescan the store dir whenever a file lands,
  // so dropping a chart in goes live with no manual reload. Coalesces a burst of
  // fs events (editor temp files, tmp+rename publishes) into one loadNewCharts()
  // via a trailing debounce, and skips overlapping rescans. Returns a stop fn.
  watchCharts(debounceMs = 500): () => void {
    if (!this.chartStore) throw new ChartError("chart store not configured (set WHOACHART_CHARTS_DIR)", 501)
    const dir = this.chartStore.dir
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    let pending = false
    let disposed = false // stop() means stop: short-circuit any queued/in-flight rescan
    const rescan = async (): Promise<void> => {
      if (disposed) return
      if (running) { pending = true; return } // don't overlap; coalesce into a follow-up
      running = true
      try {
        const { loaded, errors } = await this.loadNewCharts()
        for (const n of loaded) logLine(n, "auto-loaded (watch)")
        for (const e of errors) logLine(e.name, `watch load failed: ${e.error}`)
      } catch (err) {
        logLine("(watch)", `rescan failed: ${errMsg(err)}`)
      } finally {
        running = false
        if (pending && !disposed) { pending = false; void rescan() }
      }
    }
    const watcher = watch(dir, () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { void rescan() }, debounceMs)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
    // fs.watch can emit 'error' (inotify watch exhaustion, dir removed) — without
    // a handler that surfaces as an unhandled event and crashes the daemon. Log
    // and degrade to manual reload instead.
    watcher.on("error", (err) => logLine("(watch)", `watcher error (auto-pickup disabled): ${errMsg(err)}`))
    logLine("(watch)", `watching ${dir} for new charts`)
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      watcher.close()
    }
  }

  // Replace a chart's definition and hot-reload it WITHOUT losing in-flight
  // marbles. The new chart must keep every node id a live marble currently sits
  // on, else we refuse (409) listing the blockers — unless forceFail, which
  // fails those orphaned marbles in place and reloads anyway. Never migrates a
  // marble to a different node (that would silently corrupt its state).
  async updateChart(
    name: string,
    yamlText: string,
    opts: { forceFail?: boolean } = {},
  ): Promise<{ name: string; warnings: LintWarning[] }> {
    return this.mutate(() => this.updateChartLocked(name, yamlText, opts))
  }

  // The update body WITHOUT the mutex. mutate() is a NON-reentrant global
  // promise-chain lock, so any caller that needs update-plus-more under ONE
  // acquisition (applyProposal: backup → swap → sidecar-delete, atomically)
  // must compose against this helper — wrapping updateChart inside another
  // mutate() deadlocks the daemon. Callers own the lock.
  private async updateChartLocked(
    name: string,
    yamlText: string,
    opts: { forceFail?: boolean } = {},
  ): Promise<{ name: string; warnings: LintWarning[] }> {
    {
      const existing = this.runtimes.get(name)
      if (!existing) throw new ChartError(`unknown chart: ${name}`, 404)
      const chart = parseChart(yamlText)
      if (chart.name !== name) {
        throw new ChartError(`chart name ${JSON.stringify(chart.name)} does not match URL ${JSON.stringify(name)}`, 400)
      }
      const lint = lintChart(chart)

      // Quiesce first: no step runs against the old chart while we swap, and the
      // live-marble set below is a stable snapshot rather than a moving target.
      // If a step won't settle, revive the chart and abort the reload (503)
      // rather than wedging the chart — and the mutation lock — on a hung node.
      try {
        await existing.engine.stop()
      } catch (err) {
        await existing.engine.resume()
        throw new ChartError(`chart "${name}" did not quiesce for reload: ${errMsg(err)}`, 503)
      }
      const live = (await existing.store.all()).filter(isLive)
      const newIds = new Set(chart.nodes.map((n) => n.id))
      const conflicts = live.filter((m) => !newIds.has(m.node))
      if (conflicts.length) {
        if (!opts.forceFail) {
          await existing.engine.resume() // refuse: revive the unchanged chart, lose nothing
          throw new ChartError("reload would orphan live marbles on dropped nodes", 409, {
            conflict: "live_marbles",
            marbles: conflicts.map((m) => ({ id: m.id, node: m.node, status: m.status })),
          })
        }
        for (const m of conflicts) {
          m.status = "failed"
          m.error = `chart reloaded; node "${m.node}" no longer exists`
          m.updatedAt = now()
          await existing.store.save(m)
          logLine(name, `force-failed marble=${m.id} (node ${m.node} dropped by reload)`)
        }
      }

      // Write back to the chart's own file (authoritative across restarts even
      // for boot-loaded charts outside the store dir), then swap the runtime.
      // The old engine is stopped at this point — if the write or rebuild throws,
      // revive it and abort (503) so the chart keeps serving rather than silently
      // wedging on a stopped engine until the next daemon restart.
      try {
        await atomicWrite(await writeTarget(existing.file), yamlText)
        const rt = await this.buildRuntime(chart, existing.file)
        this.runtimes.set(name, rt)
        this.armTriggers(chart)
        this.staleWarned.delete(name) // the file and the runtime agree again
      } catch (err) {
        await existing.engine.resume()
        throw new ChartError(`chart "${name}" reload failed during rebuild: ${errMsg(err)}`, 503)
      }
      logLine(
        name,
        `reloaded (preserved=${live.length - conflicts.length}${conflicts.length ? ` force-failed=${conflicts.length}` : ""})`,
      )
      return { name, warnings: lint.warnings }
    }
  }

  // Remove a chart and stop its engine. Refuses (409) when live marbles exist
  // unless force=true. By default the marble run-state files are KEPT for audit;
  // purge=true also wipes them.
  async deleteChart(name: string, opts: { force?: boolean; purge?: boolean } = {}): Promise<{ name: string; purged: boolean }> {
    return this.mutate(async () => {
      const rt = this.runtimes.get(name)
      if (!rt) throw new ChartError(`unknown chart: ${name}`, 404)
      if (!opts.force) {
        const live = (await rt.store.all()).filter(isLive)
        if (live.length) {
          throw new ChartError("chart has live marbles; pass force=true to delete", 409, {
            conflict: "live_marbles",
            marbles: live.map((m) => ({ id: m.id, node: m.node, status: m.status })),
          })
        }
      }
      try {
        await rt.engine.stop()
      } catch (err) {
        await rt.engine.resume()
        throw new ChartError(`chart "${name}" did not quiesce for delete: ${errMsg(err)}`, 503)
      }
      this.runtimes.delete(name)
      this.scheduler.disarm(name)
      // Fire-and-forget: dispose stops the run-supervisor session best-effort
      // and clears its timers; a rejecting launcher never blocks the delete.
      void this.runManager.dispose(name)
      await unlink(rt.file).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      })
      if (opts.purge) await rt.store.purge() // else leave run-state on disk for audit
      // Run reports follow the marble-store audit convention: kept by default,
      // wiped with purge. A pending proposal is PENDING STATE, not audit data —
      // meaningless without its chart, so it always goes.
      if (opts.purge) await rm(this.reportsDir(name), { recursive: true, force: true }).catch(() => {})
      await unlink(this.proposalPath(name)).catch(() => {})
      logLine(name, `deleted (force=${!!opts.force} purge=${!!opts.purge})`)
      return { name, purged: !!opts.purge }
    })
  }

  // --- run reports + improvement proposals (supervised runs) ---

  // Like rt() but HTTP-shaped: unknown chart → 404 (rt()'s bare Error maps to a
  // generic 400 in the control API's catch).
  private rt404(name: string): ChartRuntime {
    const rt = this.runtimes.get(name)
    if (!rt) throw new ChartError(`unknown chart: ${name}`, 404)
    return rt
  }

  // Sidecars anchor in the daemon-writable chart store dir (falling back to the
  // marble store dir when no chart store is configured) — NEVER "next to the
  // chart file": boot-listed charts can live in read-only places like examples/.
  // A `<chart>.reports/` DIRECTORY and a `.json` sidecar both fail
  // ChartStore.listNames()'s *.ya?ml filter, so neither can be loaded as a chart.
  private sidecarBase(): string {
    return this.opts.chartsDir ?? this.opts.storeDir
  }
  private reportsDir(name: string): string {
    return join(this.sidecarBase(), `${name}.reports`)
  }
  private proposalPath(name: string): string {
    return join(this.sidecarBase(), `${name}.proposal.json`)
  }

  // runId is CLIENT-SUPPLIED and spliced into filesystem paths — the exact
  // traversal assertSafeChartName exists to block for chart names. Validated on
  // every read AND write path before any fs op.
  private static RUN_ID = /^[a-z0-9-]+$/
  private assertSafeRunId(runId: unknown): string {
    if (typeof runId !== "string" || !runId || !Daemon.RUN_ID.test(runId)) {
      throw new ChartError(`invalid runId (expected [a-z0-9-]+): ${JSON.stringify(runId)}`, 400)
    }
    return runId
  }

  // Reports can carry a whole run's narrative but must not become a disk-fill
  // vector for a misbehaving agent.
  private static REPORT_MAX_BYTES = 512 * 1024

  async saveReport(name: string, runId: unknown, markdown: unknown): Promise<{ runId: string }> {
    this.rt404(name) // 404 for unknown charts before any fs work
    const id = this.assertSafeRunId(runId)
    if (typeof markdown !== "string" || !markdown) throw new ChartError("expected { runId, markdown }", 400)
    if (Buffer.byteLength(markdown, "utf8") > Daemon.REPORT_MAX_BYTES) {
      throw new ChartError(`report too large (max ${Daemon.REPORT_MAX_BYTES} bytes)`, 400)
    }
    const dir = this.reportsDir(name)
    await mkdir(dir, { recursive: true })
    await atomicWrite(join(dir, `run-${id}.md`), markdown)
    logLine(name, `run report stored run=${id} (${Buffer.byteLength(markdown, "utf8")} bytes)`)
    return { runId: id }
  }

  async listReports(name: string): Promise<{ runId: string; mtime: string }[]> {
    this.rt404(name)
    const dir = this.reportsDir(name)
    const entries = await readdir(dir).catch(() => [] as string[]) // no dir yet = no reports
    const out: { runId: string; mtime: string }[] = []
    for (const f of entries) {
      const m = /^run-([a-z0-9-]+)\.md$/.exec(f)
      if (!m) continue
      const s = await stat(join(dir, f)).catch(() => null)
      if (s) out.push({ runId: m[1], mtime: s.mtime.toISOString() })
    }
    // Newest first — the UI shows the tail of a long history.
    return out.sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
  }

  async getReport(name: string, runId: unknown): Promise<{ runId: string; markdown: string }> {
    this.rt404(name)
    const id = this.assertSafeRunId(runId)
    const md = await readFile(join(this.reportsDir(name), `run-${id}.md`), "utf8").catch(() => null)
    if (md === null) throw new ChartError(`no report for run ${id}`, 404)
    return { runId: id, markdown: md }
  }

  // One pending proposal per chart: full replacement YAML + rationale, hash-
  // pinned to the chart content it was authored against so apply can refuse
  // stale ones instead of silently reverting later manual edits.
  async saveProposal(
    name: string,
    body: { yaml?: unknown; rationale?: unknown; runId?: unknown },
  ): Promise<{ warnings: LintWarning[] }> {
    const rt = this.rt404(name)
    if (typeof body.yaml !== "string" || !body.yaml) throw new ChartError("expected { yaml, rationale, runId }", 400)
    // Same disk-fill guard as reports — the writer is the same agent.
    if (Buffer.byteLength(body.yaml, "utf8") > Daemon.REPORT_MAX_BYTES) {
      throw new ChartError(`proposal too large (max ${Daemon.REPORT_MAX_BYTES} bytes)`, 400)
    }
    const rationale = typeof body.rationale === "string" ? body.rationale : ""
    const runId = body.runId === undefined ? undefined : this.assertSafeRunId(body.runId)
    // Validate at POST time — an invalid proposal is rejected with the parse
    // error so the agent can fix and resubmit; it is never stored.
    const proposed = parseChart(body.yaml)
    if (proposed.name !== name) {
      throw new ChartError(`proposal chart name ${JSON.stringify(proposed.name)} does not match ${JSON.stringify(name)}`, 400)
    }
    const lint = lintChart(proposed)
    const current = await readFile(rt.file, "utf8")
    const record = {
      yaml: body.yaml,
      rationale,
      runId,
      createdAt: now(),
      // Staleness pin: sha256 of the chart file content at authoring time.
      baseHash: sha256(current),
    }
    await atomicWrite(this.proposalPath(name), JSON.stringify(record, null, 2))
    logLine(name, `improvement proposal stored${runId ? ` run=${runId}` : ""}`)
    return { warnings: lint.warnings }
  }

  async getProposal(name: string): Promise<Record<string, unknown>> {
    this.rt404(name)
    const raw = await readFile(this.proposalPath(name), "utf8").catch(() => null)
    if (raw === null) throw new ChartError(`no pending proposal for ${name}`, 404)
    return this.parseProposal(name, raw)
  }

  // Parse a proposal sidecar with a clear error on corruption (a truncated
  // write, a hand-edit) instead of a raw SyntaxError → opaque 400.
  private parseProposal(name: string, raw: string): Record<string, unknown> {
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      throw new ChartError(`pending proposal for ${name} is corrupt (unparseable JSON) — dismiss it`, 500)
    }
  }

  async dismissProposal(name: string): Promise<{ dismissed: true }> {
    this.rt404(name)
    const err = await unlink(this.proposalPath(name)).then(
      () => null,
      (e) => e as NodeJS.ErrnoException,
    )
    if (err) {
      if (err.code === "ENOENT") throw new ChartError(`no pending proposal for ${name}`, 404)
      throw err
    }
    logLine(name, `improvement proposal dismissed`)
    return { dismissed: true }
  }

  // Apply the pending proposal: ONE mutate() acquisition covers the live-marble
  // refusal, the staleness check, the backup, the swap, and the sidecar delete —
  // so the .bak provably matches what was replaced and no concurrent PUT can
  // interleave. Refuses while ANY marble is live: "no mid-run chart edits" is a
  // hard boundary for this seam (stricter than updateChart's dropped-node
  // check), so an auto-mode agent colliding with the next run backs off to a
  // pending proposal instead of hot-swapping code under live work.
  async applyProposal(name: string): Promise<{ name: string; warnings: LintWarning[]; backup: string }> {
    return this.mutate(async () => {
      const rt = this.runtimes.get(name)
      if (!rt) throw new ChartError(`unknown chart: ${name}`, 404)
      const raw = await readFile(this.proposalPath(name), "utf8").catch(() => null)
      if (raw === null) throw new ChartError(`no pending proposal for ${name}`, 404)
      const prop = this.parseProposal(name, raw) as { yaml: string; baseHash?: string; createdAt?: string }
      const live = (await rt.store.all()).filter(isLive)
      if (live.length) {
        throw new ChartError("proposal apply refused: chart has live marbles", 409, {
          conflict: "live_marbles",
          marbles: live.map((m) => ({ id: m.id, node: m.node, status: m.status })),
        })
      }
      const current = await readFile(rt.file, "utf8")
      if (prop.baseHash && sha256(current) !== prop.baseHash) {
        throw new ChartError("proposal is stale: the chart changed after it was authored", 409, {
          conflict: "proposal_stale",
        })
      }
      // Backup BEFORE the swap, same target resolution as the swap itself (a
      // symlinked chart backs up next to the real file). `.bak` fails the
      // store's *.ya?ml filter, so it can never be loaded as a chart.
      const target = await writeTarget(rt.file)
      const backup = `${target}.${Date.now()}.bak`
      await atomicWrite(backup, current)
      const res = await this.updateChartLocked(name, prop.yaml)
      // Unlink only the proposal we actually applied: saveProposal takes no
      // mutex, so a NEW proposal POSTed during this (slow: quiesce + rebuild)
      // apply may have overwritten the sidecar — deleting it unseen would
      // silently discard work its author got a 201 for.
      const after = await readFile(this.proposalPath(name), "utf8").catch(() => null)
      if (after !== null) {
        // A corrupt sidecar here (concurrent truncated write) → leave it pending
        // rather than unlink blindly; the apply itself already succeeded.
        const cur = (() => { try { return JSON.parse(after) as { createdAt?: string } } catch { return null } })()
        if (cur && cur.createdAt === prop.createdAt) await unlink(this.proposalPath(name)).catch(() => {})
        else logLine(name, `a newer or unparseable proposal arrived during apply — left pending`)
      }
      logLine(name, `improvement proposal applied (backup ${basename(backup)})`)
      return { name, warnings: res.warnings, backup: basename(backup) }
    })
  }

  private rt(name: string): ChartRuntime {
    const rt = this.runtimes.get(name)
    if (!rt) throw new Error(`unknown chart: ${name}`)
    return rt
  }

  private nodeById(rt: ChartRuntime, id: string): ChartNode | undefined {
    return rt.chart.nodes.find((n) => n.id === id)
  }

  def(name: string): ChartDef {
    const rt = this.rt(name)
    const boxes: Record<string, NodeBox> = {}
    for (const [id, b] of rt.layout.boxes) boxes[id] = b
    return {
      name: rt.chart.name,
      start: rt.start,
      nodes: rt.chart.nodes.map((n) => ({
        id: n.id,
        type: n.type,
        name: n.name,
        decider: n.decider,
        // Docs are intentionally NOT run through redactSecrets — they're
        // human-authored prose, not config values that might carry credentials.
        description: n.description,
        doc: n.doc,
        color: n.color,
        present: n.present,
        stuck_after: n.stuck_after,
        timeout: n.timeout,
        retry: n.retry,
        on_leave: n.on_leave,
        config: redactSecrets(n.config) as Record<string, unknown>,
        form: n.type === "source" ? ((n.config as Record<string, unknown>).form as FormField[] | undefined) : undefined,
      })),
      edges: rt.chart.edges.map((e) => ({ from: e.from, to: e.to, name: e.name, default: e.default, form: e.form })),
      layout: { boxes, width: rt.layout.width, height: rt.layout.height },
      triggers: rt.chart.triggers,
      // Metadata only — never the `run` command (see ChartDef.hooks).
      hooks: rt.chart.hooks?.map((h) => ({ on: h.on, node: h.node, edge: h.edge, timeout: h.timeout })),
      // Re-linted per request: the live chart may have been hot-reloaded since boot.
      lint: lintChart(rt.chart).warnings,
      // Presence flag + config only — never the brief text (see ChartDef.supervisor).
      supervisor: rt.chart.supervisor
        ? {
            brief: true,
            events: rt.chart.supervisor.events,
            heartbeat: rt.chart.supervisor.heartbeat,
            improve: rt.chart.supervisor.improve,
          }
        : undefined,
    }
  }

  // Names of every loaded collection (the registry listing).
  collections(): string[] {
    return [...this.collectionRegistry.keys()]
  }

  // Compose a collection's identity + each member's live status. Members are
  // resolved against currently-loaded runtimes: a member naming an unloaded
  // chart is `missing: true` (R4/R8) — the call never throws on a stale member,
  // and the other members compose normally. Throws ChartError(404) only when the
  // COLLECTION itself is unknown.
  collection(name: string): CollectionView {
    // Check the store first so a read on a daemon with collections DISABLED is a
    // 501 (feature off), not a 404 (name not found) — otherwise a client can't
    // tell "collections unconfigured" from "typo'd name". Mirrors the 501 the
    // write paths already return; the plan (U3) specifies 501 on this read too.
    if (!this.collectionStore) throw new ChartError("collection store not configured (set WHOACHART_COLLECTIONS_DIR)", 501)
    const entry = this.collectionRegistry.get(name)
    if (!entry) throw new ChartError(`unknown collection: ${name}`, 404)
    const { collection } = entry
    return {
      name: collection.name,
      title: collection.title,
      description: collection.description,
      members: collection.members.map((m) => this.memberStatus(m)),
    }
  }

  // Reduce one chart's live ViewState snapshot to the counts a member card shows.
  // No new telemetry: everything comes from the snapshot the canvas already polls.
  private memberStatus(name: string): MemberStatus {
    const rt = this.runtimes.get(name)
    if (!rt) return { name, missing: true }
    const snap = rt.view.snapshot()
    const blocked = snap.live.filter((m) => m.status === "blocked").length
    const ended = Object.values(snap.ends).reduce((sum, t) => sum + t.total, 0)
    // lastOutcome is only HONEST on a single-END-NODE chart: the snapshot carries
    // no cross-end ordering, so a chart with multiple ends can't say which run
    // finished most recently, and a "last: done" badge that silently reflects an
    // arbitrary end would mislead. Key on the chart's end-node COUNT (not how many
    // ends have fired yet) so the badge's presence is stable, not flickering on as
    // the first end fires and off once a second does. One end → recent.at(-1) is
    // the most recent terminal; multiple (or zero) ends → leave it null.
    const endNodeCount = rt.chart.nodes.filter((n) => n.type === "end").length
    let lastOutcome: "done" | "failed" | null = null
    if (endNodeCount === 1) {
      const tally = Object.values(snap.ends)[0]
      const last = tally?.recent.at(-1)
      if (last) lastOutcome = last.status === "failed" ? "failed" : "done"
    }
    return {
      name,
      missing: false,
      inFlight: snap.live.length,
      blocked,
      failed: snap.deadLetter.length,
      ended,
      lastOutcome,
    }
  }

  // Register a brand-new collection from a manifest and bring it live (hot, no
  // restart). Rejects 409 if the name already exists. Serialized via mutate() so
  // it can't interleave with a concurrent chart/collection swap.
  async registerCollection(yamlText: string): Promise<{ name: string }> {
    if (!this.collectionStore) throw new ChartError("collection store not configured (set WHOACHART_COLLECTIONS_DIR)", 501)
    return this.mutate(async () => {
      const collection = parseCollection(yamlText) // schema errors → 400 (controlApi)
      assertSafeChartName(collection.name) // path-traversal guard before any fs op
      if (this.collectionRegistry.has(collection.name) || (await this.collectionStore!.exists(collection.name))) {
        throw new ChartError(`collection already exists: ${collection.name}`, 409)
      }
      await this.collectionStore!.write(collection.name, yamlText)
      const file = this.collectionStore!.path(collection.name)
      this.collectionRegistry.set(collection.name, { collection, file })
      logLine(`collection:${collection.name}`, "registered")
      return { name: collection.name }
    })
  }

  // Register a collection manifest that lives at an arbitrary path (register-by-
  // reference): a symlink into the store dir keeps it discoverable across
  // restarts with no side index. Loopback-only at the route, like every write.
  async registerCollectionByPath(targetPath: string): Promise<{ name: string }> {
    if (!this.collectionStore) throw new ChartError("collection store not configured (set WHOACHART_COLLECTIONS_DIR)", 501)
    return this.mutate(async () => {
      const abs = isAbsolute(targetPath) ? targetPath : join(process.cwd(), targetPath)
      const collection = parseCollection(await readFile(abs, "utf8")) // bad manifest / ENOENT → 400
      assertSafeChartName(collection.name)
      if (this.collectionRegistry.has(collection.name) || (await this.collectionStore!.exists(collection.name))) {
        throw new ChartError(`collection already exists: ${collection.name}`, 409)
      }
      const linkPath = await this.collectionStore!.link(collection.name, abs)
      this.collectionRegistry.set(collection.name, { collection, file: linkPath })
      logLine(`collection:${collection.name}`, `registered by reference -> ${abs}`)
      return { name: collection.name }
    })
  }

  // Rescan the collection-store dir and bring live any manifest not already
  // loaded — the "I dropped a manifest in the dir" path, hot with no restart.
  // Additive-only and isolates a bad file, mirroring loadNewCharts.
  async loadNewCollections(): Promise<{ loaded: string[]; errors: { name: string; error: string }[] }> {
    if (!this.collectionStore) throw new ChartError("collection store not configured (set WHOACHART_COLLECTIONS_DIR)", 501)
    return this.mutate(async () => {
      const loaded: string[] = []
      const errors: { name: string; error: string }[] = []
      for (const name of await this.collectionStore!.listNames()) {
        if (this.collectionRegistry.has(name)) continue
        try {
          const file = await this.collectionStore!.resolvePath(name)
          const collection = parseCollection(await readFile(file, "utf8"))
          this.collectionRegistry.set(collection.name, { collection, file })
          loaded.push(collection.name)
          logLine(`collection:${collection.name}`, "loaded (rescan)")
        } catch (err) {
          errors.push({ name, error: errMsg(err) })
        }
      }
      return { loaded, errors }
    })
  }

  // NOTE: `opts.start` targeting a non-source node bypasses intake-form
  // validation by design (operator-trusted API, used for testing/repair).
  // UI clients must not surface arbitrary `start` to end users.
  async submit(name: string, opts: SubmitOpts = {}): Promise<Marble> {
    // Serialized with chart mutations: a submit must not enqueue onto an engine
    // that a concurrent hot-reload is about to quiesce-and-discard, or the marble
    // would persist as queued on the dead engine and never be pumped.
    return this.mutate(async () => {
      const rt = this.rt(name)
      const startId = opts.start ?? rt.start
      const startNode = this.nodeById(rt, startId)
      let context = opts.context ?? {}
      const form = startNode?.type === "source"
        ? ((startNode.config as Record<string, unknown>).form as FormField[] | undefined)
        : undefined
      if (form) context = validateForm(form, context) // throws FormError → API 400
      const m = newMarble(name, startId, context, opts.workpiece)
      logLine(name, `marble submitted id=${m.id} start=${m.node}`)
      await rt.engine.submit(m)
      return m
    })
  }

  // Inbound webhook -> a marble at the bound source. The hook id comes from the
  // chart's triggers; the request body becomes context (merged over the
  // trigger's static context) and is form-validated inside submit(). Tailnet-
  // internal: gated like other triggers, NOT a chart write.
  async fireWebhook(name: string, hookId: string, body: Record<string, unknown>): Promise<Marble> {
    const rt = this.runtimes.get(name)
    if (!rt) throw new ChartError(`unknown chart: ${name}`, 404)
    const trigger = (rt.chart.triggers ?? []).find((t) => t.webhook === hookId)
    if (!trigger) throw new ChartError(`no webhook "${hookId}" on chart "${name}"`, 404)
    logLine(name, `webhook "${hookId}" fired`)
    return this.submit(name, { start: trigger.start, context: { ...(trigger.context ?? {}), ...body } })
  }

  async marbles(name: string): Promise<Marble[]> {
    return this.rt(name).store.all()
  }

  async marble(name: string, id: string): Promise<Marble | null> {
    return this.rt(name).store.load(id)
  }

  async retry(name: string, id: string): Promise<void> {
    return this.mutate(async () => {
      logLine(name, `retry requested marble=${id}`)
      await this.rt(name).engine.retry(id)
    })
  }

  async focusSession(name: string, id: string): Promise<"ok" | "no-session" | "session-gone" | "unreachable"> {
    const m = await this.rt(name).store.load(id)
    const session = m?.context._session
    if (typeof session !== "string" || !session) return "no-session"
    const result = await this.opts.client.panToSession(session)
    if (result === "ok") return "ok"
    if (result === "no-run") return "session-gone"
    return "unreachable"
  }

  // Resume a blocked marble (agent done / human decision). Validates the
  // chosen edge's form against the merge payload, then stops the marble's
  // agent session unless the node opts into keep_session.
  async signal(name: string, id: string, sig: { next?: string; merge?: Record<string, unknown> } = {}): Promise<void> {
    // Serialized with chart mutations for the same reason as submit() — the
    // re-queue must land on the live engine, not one being swapped out.
    return this.mutate(async () => {
      const rt = this.rt(name)
      logLine(name, `signal received marble=${id} next=${sig.next ?? "-"}`)
      const before = await rt.store.load(id)
      if (before && before.status === "blocked") {
        const edges = rt.chart.edges.filter((e) => e.from === before.node)
        const edge = sig.next
          ? edges.find((e) => e.name === sig.next) ?? edges.find((e) => e.to === sig.next)
          : edges.length === 1 ? edges[0] : edges.find((e) => e.default)
        if (edge?.form) sig = { ...sig, merge: validateForm(edge.form, sig.merge ?? {}) } // throws FormError → API 400
      }
      await rt.engine.signal(id, sig)
      const session = before?.context._session
      if (typeof session === "string" && session && this.launcher) {
        const node = this.nodeById(rt, before!.node)
        if (node?.type === "agent" && (node.config as Record<string, unknown>).keep_session !== true) {
          // Fire-and-forget teardown, but never let a rejecting launcher surface as
          // an unhandled promise rejection in the daemon.
          void this.launcher.stopSession(session).catch((err) =>
            logLine(name, `session stop failed for ${session}: ${String(err).split("\n")[0]}`),
          )
        }
      }
    })
  }

  // Merge context into a marble WITHOUT advancing it — the agent's "inject a
  // decision brief while it sits at the gate" verb. Deep-merges `merge` into
  // marble.context and persists; it deliberately does NOT touch edges/engine, so
  // a blocked marble stays blocked and the operator still makes the call.
  // Serialized with chart mutations so it can't land on a runtime mid-swap.
  async annotate(name: string, id: string, merge: Record<string, unknown>): Promise<Marble> {
    return this.mutate(async () => {
      const rt = this.rt(name)
      const m = await rt.store.load(id)
      if (!m) throw new ChartError(`marble not found: ${id}`, 404)
      m.context = deepMerge(m.context, merge)
      m.updatedAt = now()
      await rt.store.save(m)
      rt.view.apply(m) // keep the live aggregate's view of this marble fresh
      logLine(name, `annotated marble=${id} keys=${Object.keys(merge).join(",") || "-"}`)
      return m
    })
  }

  // Resolve an `as: markdown_file` present entry to the file's text. The path is
  // taken from the marble's CONTEXT (the present spec names the key) — never from
  // a caller-supplied path — so this reads no more than annotate/emit already
  // wrote. Returns null when the chart/marble/spec/file isn't found or readable.
  async presentFile(name: string, id: string, key: string): Promise<{ path: string; markdown: string } | null> {
    const rt = this.runtimes.get(name)
    if (!rt) return null
    const m = await rt.store.load(id)
    if (!m) return null
    const node = this.nodeById(rt, m.node)
    const spec = node?.present?.find((p) => p.key === key && p.as === "markdown_file")
    if (!spec) return null
    const path = m.context[key]
    if (typeof path !== "string" || !path) return null
    try {
      return { path, markdown: await readFile(path, "utf8") }
    } catch {
      return null
    }
  }

  // Bounded live view aggregate for the UI to poll. O(1) — no store scans.
  snapshot(name: string): ViewSnapshot {
    return this.rt(name).view.snapshot()
  }

  // Delta of a node's live-output feed since the caller's cursor (ring-bounded,
  // so since=0 returns at most one ring's worth, never a full replay).
  logsSince(name: string, nodeId: string, since: number, marble?: string): LogDelta {
    return this.rt(name).logs.since(nodeId, since, marble)
  }
}
