import type { Chart, ChartNode, HookEvent, Marble, MarbleStatus, SupervisorSpec } from "./types"
import { SpawnSessionError, type SessionLauncher } from "./tinstar"
import { realClock, type Clock } from "./scheduler"
import { everyToMs } from "./cron"
import { buildRunBrief, buildRetroPrompt, sanitizeSessionName } from "./supervisor"

// Per-RUN background supervisor lifecycle. A "run" is emergent from marble
// statuses: it starts when a chart's live count (queued|running|blocked) goes
// 0→1 and drains when it returns to 0 with at least one exit. One hidden
// Tinstar session per run: spawned at 0→1, fed doorbells + heartbeats while
// live, sent a retro at drain, reaped if it lingers. Everything here is OFF the
// engine's critical path — a down Tinstar means an unsupervised run, never a
// wedged marble or quiesce.

const LIVE: ReadonlySet<MarbleStatus> = new Set(["queued", "running", "blocked"])
// Delivery attempts per prompt. Immediate retries (no backoff): transient
// Tinstar hiccups either clear instantly or the heartbeat/reaper backstops
// take over — a backoff timer here would just delay the queue behind it.
const DELIVERY_ATTEMPTS = 3
// Flush-collapse threshold: a big backlog (Tinstar outage, chatty events:)
// costs one agent turn per prompt, so everything older than the tail collapses
// into one summary line.
const COLLAPSE_OVER = 5
const COLLAPSE_KEEP = 3

interface QueuedPrompt {
  text: string
  // The retro is the one prompt whose loss costs the run its report — dropped
  // retros log a warning (doorbells just lean on the heartbeat backstop).
  retro?: boolean
}

// One run epoch. Timers and the delivery queue live HERE (not per chart) so an
// overlapping next run can never inherit — or cancel — the old run's state. The
// reaper deliberately keys on this object's session, not on epoch currency.
interface RunEpoch {
  runId: string
  session: string
  sup: SupervisorSpec // spawn-time config snapshot — a hot-reload doesn't retarget a live run
  spawned: boolean
  drained: boolean
  reaped: boolean
  sawExit: boolean
  // Run drained before the spawn resolved AND the retro could not ride the
  // create-body brief (drain landed while the create was in flight). The
  // spawn-resolve handler delivers it via the queue as a fallback.
  retroPending: boolean
  queue: QueuedPrompt[]
  pumping: boolean
  stopHeartbeat: (() => void) | null
  cancelReaper: (() => void) | null
  cancelRetry: (() => void) | null
  staleCleared: boolean
}

interface ChartState {
  chart: Chart
  // Every marble the chart has ever surfaced through onChange/seed, keyed by
  // id. createdAt rides along because the runId derives from the oldest LIVE
  // marble's creation time (deterministic across daemon restarts — see runIdFor).
  marbles: Map<string, { status: MarbleStatus; createdAt: string }>
  run: RunEpoch | null
}

export interface RunSupervisorOpts {
  launcher?: SessionLauncher
  clock?: Clock
  // Control-API base the briefs embed (publicUrl, not loopback — the session
  // must actually reach it; same rationale as the widget loop).
  apiBase: string
  // Resolved lazily: the agent space id lands after Daemon.start()'s ensureSpace.
  spaceId?: () => string | undefined
  tinstarBase?: string
  log?: (chart: string, msg: string) => void
  // Session names currently known to Tinstar (for the boot sweep). null = down.
  listSessions?: () => Promise<string[] | null>
  retryMs?: number
  reaperMs?: number
}

export class RunSupervisorManager {
  private states = new Map<string, ChartState>()
  private clock: Clock
  private retryMs: number
  private reaperMs: number

  constructor(private opts: RunSupervisorOpts) {
    this.clock = opts.clock ?? realClock
    this.retryMs = opts.retryMs ?? 15_000
    this.reaperMs = opts.reaperMs ?? 15 * 60_000
  }

  private log(chart: string, msg: string): void {
    this.opts.log?.(chart, msg)
  }

  private liveCount(state: ChartState): number {
    let n = 0
    for (const m of state.marbles.values()) if (LIVE.has(m.status)) n++
    return n
  }

  // Wire a chart in (boot, register, hot-reload). MUST run before
  // engine.resume(): resumed marbles stream onChange immediately, and an
  // unseeded tally would misread the first transition. Re-attach (hot-reload)
  // preserves the current run untouched — its epoch keeps the spawn-time config
  // snapshot; the NEW chart def governs future runs. A supervisor block added
  // mid-run therefore attaches at the next run, not the current one.
  attach(chart: Chart, marbles: Marble[]): void {
    const map = new Map(marbles.map((m) => [m.id, { status: m.status, createdAt: m.createdAt }]))
    const existing = this.states.get(chart.name)
    if (existing) {
      existing.chart = chart
      existing.marbles = map
      const run = existing.run
      if (run && !run.drained && this.liveCount(existing) === 0) {
        // The reload changed the live set out-of-band (e.g. forceFail writes the
        // store directly, bypassing onChange). The run IS over — drain it even
        // though no exit flowed through us, or the session leaks until delete.
        this.drain(existing, run)
      }
      return
    }
    const state: ChartState = { chart, marbles: map, run: null }
    this.states.set(chart.name, state)
    // Boot recovery: live marbles already in the store mean an in-flight run.
    // The deterministic runId recomputes the pre-restart session name, so the
    // spawn 409s into the stale-clear path and reclaims it instead of leaking.
    if (this.liveCount(state) > 0) this.startRun(state, { recovered: true })
  }

  // Status-transition tap, wired into Engine onChange. This — not EngineEvent —
  // is where 0→1 lives: submit() fires no event (the first event is `enter`),
  // but every persist flows through onChange.
  onChange(chartName: string, m: Marble): void {
    const state = this.states.get(chartName)
    if (!state) return
    const prev = state.marbles.get(m.id)?.status
    const before = this.liveCount(state)
    state.marbles.set(m.id, { status: m.status, createdAt: m.createdAt })
    const after = this.liveCount(state)

    const run = state.run
    if (run && !run.drained && prev !== undefined && LIVE.has(prev) && !LIVE.has(m.status)) {
      run.sawExit = true
    }
    if (before === 0 && after > 0) {
      // New epoch. A previous drained run may still be waiting on its reaper —
      // that's fine, its timers/queue are epoch-owned and the reaper keys on its
      // own session name.
      this.startRun(state)
      return
    }
    if (run && !run.drained && after === 0 && run.sawExit) {
      this.drain(state, run)
    }
  }

  // Doorbell tap, wired into Engine onHookEvent (the full 7-name hook
  // vocabulary — start/leave have no EngineEvent). Fires into the current
  // epoch's serial queue; delivery is lossy by design (heartbeat backstop).
  onHookEvent(chartName: string, event: HookEvent, marble: Marble, node: ChartNode): void {
    const state = this.states.get(chartName)
    const run = state?.run
    if (!state || !run || run.drained || run.reaped) return
    if (!run.sup.events.includes(event)) return
    const payload = {
      whoachart: "doorbell",
      event,
      marble: marble.id,
      node: node.id,
      decider: node.decider ?? null,
      error: marble.error ?? null,
    }
    this.enqueue(state.chart.name, run, {
      text: `${JSON.stringify(payload)}\nDoorbell — re-read GET ${this.opts.apiBase}/api/charts/${state.chart.name}/state before acting.`,
    })
  }

  // Tear one chart down (delete path / daemon shutdown). Stops — not deletes —
  // a live session: a stopped session still holds its name, so the next boot's
  // deterministic-runId 409 reclaim (or the boot sweep) finishes the job.
  // Returns the stop promise so disposeAll can bound-wait on shutdown.
  dispose(chartName: string): Promise<void> {
    const state = this.states.get(chartName)
    if (!state) return Promise.resolve()
    this.states.delete(chartName)
    const run = state.run
    state.run = null
    if (!run) return Promise.resolve()
    run.stopHeartbeat?.()
    run.cancelReaper?.()
    run.cancelRetry?.()
    if (run.spawned && this.opts.launcher) {
      return this.opts.launcher.stopSession(run.session).catch((err) => {
        this.log(chartName, `run supervisor stop failed for ${run.session}: ${String(err).split("\n")[0]}`)
      })
    }
    // Not yet spawned: the spawn-resolve handler sees the state gone and stops
    // the orphan itself.
    return Promise.resolve()
  }

  disposeAll(): Promise<void> {
    const stops = [...this.states.keys()].map((name) => this.dispose(name))
    return Promise.allSettled(stops).then(() => {})
  }

  // Boot sweep: delete Tinstar sessions named like a known chart's run
  // supervisor but not belonging to the current epoch — the crash-between-
  // drain-and-reaper leftovers (reaper timers die with the daemon, and
  // background sessions are invisible, so nothing else ever cleans them).
  async sweepStale(): Promise<void> {
    if (!this.opts.listSessions || !this.opts.launcher) return
    const sessions = await this.opts.listSessions().catch(() => null)
    if (!sessions) return
    // Exempt EVERY attached chart's current session, not just the sweeping
    // chart's own — chart "jira"'s prefix also matches "jira-morning"'s
    // sessions, and a just-recovered sibling run must not be collateral.
    const current = new Set<string>()
    for (const st of this.states.values()) if (st.run) current.add(st.run.session)
    for (const [name] of this.states) {
      const prefix = `${sanitizeSessionName(`wc-run-${name}`)}-`
      for (const s of sessions) {
        if (!s.startsWith(prefix) || current.has(s)) continue
        // Sibling guard: a session belongs to THIS chart only when the
        // remainder is a bare base36 runId. A sibling chart's session always
        // carries another dash (its own name segment) before its runId.
        if (!/^[0-9a-z]+$/.test(s.slice(prefix.length))) continue
        this.log(name, `sweeping stale run supervisor session ${s}`)
        void this.opts.launcher.deleteSession(s).catch(() => {})
      }
    }
  }

  // --- internals ---

  // Deterministic run identity: the oldest LIVE marble's creation time, in
  // base36 MILLISECONDS. A daemon restarted mid-run recomputes the SAME session
  // name and the 409 stale-clear path reclaims the old session instead of
  // orphaning an invisible one. Distinct runs get distinct ids (a later run's
  // oldest marble was created later) — ms precision because back-to-back runs
  // inside one wall-clock second are real (fast-failing run, rapid resubmit)
  // and a second-precision collision would 409 the NEW run into deleting the
  // OLD run's session mid-retro.
  private runIdFor(state: ChartState): string {
    let oldest = Number.POSITIVE_INFINITY
    for (const m of state.marbles.values()) {
      if (!LIVE.has(m.status)) continue
      const t = Date.parse(m.createdAt)
      if (!Number.isNaN(t) && t < oldest) oldest = t
    }
    if (!Number.isFinite(oldest)) oldest = this.clock.now()
    return oldest.toString(36)
  }

  private startRun(state: ChartState, opts: { recovered?: boolean } = {}): void {
    const sup = state.chart.supervisor
    if (!sup || !this.opts.launcher) return
    if (state.run && !state.run.drained) return // idempotence: one session per epoch
    const runId = this.runIdFor(state)
    const session = sanitizeSessionName(`wc-run-${state.chart.name}-${runId}`)
    // Retry-after-drain: Engine.retry preserves the marble's createdAt, so a
    // retried marble recomputes the DRAINED epoch's exact session name. The 409
    // stale-clear path reclaims the name physically (killing any undelivered
    // retro with it — unavoidable once the name is reused), but the old epoch's
    // still-armed reaper would later delete the NEW run's live session by that
    // same name. Disarm it and mark the old epoch reaped before spawning.
    const prev = state.run
    if (prev && prev.session === session) {
      prev.cancelReaper?.()
      prev.cancelReaper = null
      prev.reaped = true
      this.log(state.chart.name, `run ${runId} reuses drained run's session name — old reaper disarmed`)
    }
    const run: RunEpoch = {
      runId,
      session,
      sup,
      spawned: false,
      drained: false,
      reaped: false,
      sawExit: false,
      retroPending: false,
      queue: [],
      pumping: false,
      stopHeartbeat: null,
      cancelReaper: null,
      cancelRetry: null,
      staleCleared: false,
    }
    state.run = run
    this.spawn(state.chart, run, opts.recovered ?? false)
  }

  private spawn(chart: Chart, run: RunEpoch, recovered: boolean): void {
    const launcher = this.opts.launcher!
    const attempt = (): void => {
      // Exception-safe like the heartbeat/reaper bodies: this runs from bare
      // retry timers AND synchronously under onChange (via startRun) — a sync
      // throw here (e.g. brief building) would otherwise ride step()'s catch
      // and fail the very marble that opened the run.
      try {
        this.attemptSpawn(chart, run, recovered, attempt)
      } catch (err) {
        this.log(chart.name, `run supervisor spawn attempt threw: ${String(err).split("\n")[0]}`)
      }
    }
    attempt()
  }

  private attemptSpawn(chart: Chart, run: RunEpoch, recovered: boolean, attempt: () => void): void {
    const launcher = this.opts.launcher!
    {
      const state = this.states.get(chart.name)
      // Chart deleted, epoch superseded, or already reaped while a retry was
      // pending — the retry timer is epoch-owned, so just stop.
      if (!state || state.run !== run || run.spawned || run.reaped) return
      // A run that already drained gets its retro IN the create-body brief: the
      // brief rides the CLI's launch argv (boot-safe), while an enter-prompt
      // flushed at spawn-resolve lands in a still-booting CLI, returns 200, and
      // vanishes — exactly the fast-failing runs that need the retro most.
      const foldRetro = run.drained && run.retroPending
      launcher
        .spawnSession({
          name: run.session,
          // publicUrl (not baseUrl): the brief embeds curl commands the spawned
          // session must actually reach (same reason as the widget loop).
          prompt:
            buildRunBrief(chart, this.opts.apiBase, {
              runId: run.runId,
              session: run.session,
              recovered,
              tinstarBase: this.opts.tinstarBase,
            }) +
            (foldRetro
              ? `\n\nThe run ALREADY drained while you were starting. Skip the watch phase and go straight to the retro below.\n\n${this.retroText(chart, run)}`
              : ""),
          project: run.sup.project,
          cliTemplate: run.sup.cli_template,
          spaceId: this.opts.spaceId?.(),
          focus: false, // never yank the user's viewport
          background: true, // born hidden; older Tinstars ignore this and spawn visible
        })
        .then(
          () => {
            const cur = this.states.get(chart.name)
            if (!cur || cur.run !== run || run.reaped) {
              // Late landing: the chart was deleted or the epoch superseded (or
              // reaped) while the spawn was in flight. Distinct from "my own run
              // drained" below — THAT session still gets its retro.
              void launcher.stopSession(run.session).catch(() => {})
              this.log(chart.name, `run supervisor spawned after teardown — stopping orphan ${run.session}`)
              return
            }
            run.spawned = true
            this.log(chart.name, `run supervisor spawned name=${run.session} run=${run.runId}`)
            if (foldRetro) run.retroPending = false // delivered via the brief
            if (run.retroPending) {
              // Drained DURING the spawn flight (after the create body was
              // sent): the brief couldn't carry the retro, so the queue must —
              // accepting the residual boot-window risk for this narrow case.
              run.retroPending = false
              this.enqueue(chart.name, run, { text: this.retroText(chart, run), retro: true })
            }
            if (!run.drained) this.startHeartbeat(chart.name, run)
            // Flush buffered doorbells (and the fallback retro, when queued).
            this.pump(chart.name, run)
          },
          (err) => {
            const cur = this.states.get(chart.name)
            if (!cur || cur.run !== run || run.reaped) return
            // 409: a stale session (prior daemon life, same deterministic name)
            // holds the record. Clear once and respawn immediately; a second
            // conflict falls back to the timer (no delete↔spawn hot loop).
            const conflict = err instanceof SpawnSessionError && err.status === 409
            if (conflict && !run.staleCleared) {
              run.staleCleared = true
              this.log(chart.name, `run supervisor name ${run.session} held by a stale session — clearing and respawning`)
              launcher.deleteSession(run.session).then(
                () => attempt(),
                (delErr) => {
                  this.log(chart.name, `stale-session clear failed (${String(delErr).split("\n")[0]}); retrying in ${this.retryMs / 1000}s`)
                  run.cancelRetry = this.clock.setTimer(this.retryMs, attempt)
                },
              )
              return
            }
            this.log(chart.name, `run supervisor spawn failed (${String(err).split("\n")[0]}); retrying in ${this.retryMs / 1000}s`)
            run.cancelRetry = this.clock.setTimer(this.retryMs, attempt)
          },
        )
    }
  }

  // Retro content comes from the epoch's spawn-time supervisor snapshot; the
  // report/proposal contract is chart-name-based, so the live chart def is fine.
  private retroText(chart: Chart, run: RunEpoch): string {
    return buildRetroPrompt({ ...chart, supervisor: run.sup }, this.opts.apiBase, run.runId, this.opts.tinstarBase)
  }

  private drain(state: ChartState, run: RunEpoch): void {
    if (run.drained) return
    run.drained = true
    run.stopHeartbeat?.()
    run.stopHeartbeat = null
    this.log(state.chart.name, `run ${run.runId} drained — sending retro, reaper in ${Math.round(this.reaperMs / 1000)}s`)
    if (run.spawned) {
      // The retro rides the SAME serial queue as doorbells (Tinstar's send-keys
      // is not atomic — concurrent sends interleave into garbage).
      this.enqueue(state.chart.name, run, { text: this.retroText(state.chart, run), retro: true })
    } else {
      // Drained before the session exists: the retro rides the CREATE-BODY
      // brief instead (boot-safe launch argv — an enter-prompt at spawn-resolve
      // lands in a booting CLI and silently vanishes with a 200).
      run.retroPending = true
    }
    // Reaper: deletes THIS epoch's session by name. Deliberately NOT gated on
    // epoch currency — a next run starting inside the grace must not leave this
    // session immortal. dispose() cancelling the timer (and startRun disarming
    // it on a name-reusing retry) are the only outs.
    run.cancelReaper = this.clock.setTimer(this.reaperMs, () => {
      try {
        // Ownership check: if a NEWER live epoch holds this very session name
        // (retry-after-drain reuse that slipped past startRun's disarm — e.g.
        // this callback was already dispatched), deleting by name would kill
        // the new run's session. Belt-and-braces with startRun's disarm.
        const curRun = this.states.get(state.chart.name)?.run
        if (curRun && curRun !== run && curRun.session === run.session && !curRun.reaped) return
        run.reaped = true
        const launcher = this.opts.launcher
        if (!launcher) return
        launcher.deleteSession(run.session).then(
          () => this.log(state.chart.name, `run supervisor ${run.session} reaped (grace expired)`),
          () => {},
        )
      } catch {
        // a throwing reaper body must never crash the daemon
      }
    })
  }

  private startHeartbeat(chartName: string, run: RunEpoch): void {
    if (run.sup.heartbeat === "off") return
    // Parse cannot throw here: parseChart validated the grammar eagerly.
    const ms = everyToMs(run.sup.heartbeat)
    let cancelled = false
    let cancelTimer: (() => void) | null = null
    const arm = (): void => {
      cancelTimer = this.clock.setTimer(ms, () => {
        // Exception-safe in both halves (sync throw here would kill the timer
        // chain; enqueue/pump handle their own async rejections).
        try {
          if (cancelled || run.drained || run.reaped) return
          this.enqueue(chartName, run, {
            text: `Heartbeat: the run is still live. GET ${this.opts.apiBase}/api/charts/${chartName}/state — act only if something needs you (stuck marble, unanswered agent gate, aged-out human gate); otherwise do nothing.`,
          })
        } catch (err) {
          this.log(chartName, `heartbeat tick failed: ${String(err).split("\n")[0]}`)
        }
        if (!cancelled) arm()
      })
    }
    arm()
    run.stopHeartbeat = () => {
      cancelled = true
      cancelTimer?.()
    }
  }

  private enqueue(chartName: string, run: RunEpoch, prompt: QueuedPrompt): void {
    run.queue.push(prompt)
    this.pump(chartName, run)
  }

  // ONE serial delivery pipeline per epoch — doorbells, heartbeats, and the
  // retro all flow through it. Serialization matters: Tinstar's enter-prompt is
  // raw tmux send-keys (type, sleep, Enter) and concurrent sends interleave.
  private pump(chartName: string, run: RunEpoch): void {
    if (run.pumping || !run.spawned || run.reaped) return
    if (run.queue.length === 0) return
    run.pumping = true
    void (async () => {
      while (run.queue.length > 0 && !run.reaped) {
        // Flush-collapse: a long backlog (buffered through a spawn or a Tinstar
        // outage) costs one agent turn per prompt. Keep the tail (the retro is
        // always last), collapse the rest into one summary.
        if (run.queue.length > COLLAPSE_OVER) {
          const dropped = run.queue.splice(0, run.queue.length - COLLAPSE_KEEP)
          run.queue.unshift({
            text: `${dropped.length} earlier events occurred while delivery was paused — GET ${this.opts.apiBase}/api/charts/${chartName}/state for current truth.`,
          })
        }
        const item = run.queue.shift()!
        let ok = false
        for (let i = 0; i < DELIVERY_ATTEMPTS && !ok; i++) {
          ok = await this.opts.launcher!.enterPrompt(run.session, item.text)
        }
        if (!ok) {
          if (item.retro) {
            // The one loss worth shouting about: no retro means no report and no
            // improvement pass. The session idles until the reaper collects it.
            this.log(chartName, `WARNING: retro delivery to ${run.session} failed after ${DELIVERY_ATTEMPTS} attempts — run ${run.runId} gets no report`)
          } else {
            this.log(chartName, `doorbell dropped after ${DELIVERY_ATTEMPTS} attempts (heartbeat will re-surface)`)
          }
        }
      }
    })()
      .catch((err) => this.log(chartName, `prompt pump failed: ${String(err).split("\n")[0]}`))
      .finally(() => {
        run.pumping = false
        // An enqueue that landed between the loop's last check and here would
        // otherwise sit until the next enqueue.
        if (run.queue.length > 0) this.pump(chartName, run)
      })
  }
}
