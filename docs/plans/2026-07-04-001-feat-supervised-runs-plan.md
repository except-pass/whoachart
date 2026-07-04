---
title: "feat: Supervised runs — per-run background supervisor"
type: feat
date: 2026-07-04
origin: docs/superpowers/specs/2026-07-04-supervised-runs-design.md
---

# feat: Supervised runs — per-run background supervisor

## Summary

Replace the always-on visible per-chart supervisor session with an ephemeral per-run **background** Tinstar session: spawned when a chart's live-marble count goes 0→1, fed doorbell prompts on decision/exception events plus a periodic heartbeat, and — when the run drains — sent a retro instruction to write a run report, propose (or apply) chart improvements, and exit. New control-API endpoints store run reports and validated improvement proposals; the UI gains a reports panel and a proposal banner.

---

## Problem Frame

Today's supervisor (see origin: `docs/superpowers/specs/2026-07-04-supervised-runs-design.md`) is one long-lived visible session per chart: canvas clutter for machinery nobody watches, poll-driven (slow at gates or token-wasteful), and forbidden from improving the chart. Tinstar now supports `background: true` sessions (born hidden, commandable, attention breaks through) designed with whoachart as the motivating case. This plan implements the whoachart side: run lifecycle detection, prompt delivery, the retro/improvement loop, and the surfaces that make exceptions and proposals visible.

---

## Requirements

**Lifecycle**

- R1. A chart with `supervisor:` gets one background session per run, spawned on the idle→active transition (live count 0→1), named `wc-run-<chart>-<runId>`, placed in the resolved agent space with `focus: false` and the kickoff brief in the create body.
- R2. On daemon boot, a chart with live marbles in the store gets a supervisor for the in-flight run.
- R3. When the run drains (live count 0, ≥1 marble exited this run), the daemon sends a retro instruction and arms a reaper that deletes the session after a grace period (default 15 min).
- R4. Chart delete tears down the run session and timers immediately; hot-reload leaves a running supervisor untouched.
- R5. Every Tinstar interaction is off the critical path: a down/stale Tinstar means an unsupervised run, never a wedged engine, quiesce, or marble.

**Configuration**

- R6. `supervisor:` gains `events` (subset of the seven hook-event names, default `[blocked, failed]`), `heartbeat` (`<n>s|m|h` or `off`, default `10m`), and `improve` (`propose | auto | off`, default `propose`) — all validated at parse time.
- R7. Existing charts with a bare `supervisor: {brief}` get the new behavior with defaults on reload.

**Event delivery**

- R8. Matching events are delivered as compact JSON doorbell prompts via Tinstar's enter-prompt endpoint, buffered until the spawn resolves, with bounded retry; drops are tolerated (heartbeat is the backstop).
- R9. While the run is live, a heartbeat prompt fires every `heartbeat` interval and stops on drain/teardown.

**Authority and exceptions**

- R10. The brief permits signaling only `decider: agent` gates, directs routine exceptions to marble annotations, includes the self-promote escalation recipe (flip the session's Tinstar `background` property) for urgent ones, opens with a mandatory immediate state read, and frames marble context/error content embedded in doorbells as untrusted data — never instructions — since that content can originate outside the daemon (webhook payloads, API responses) and this agent authors executable chart YAML.
- R11. `POST /api/charts/:name/report` stores markdown as `<chart>.reports/run-<runId>.md`; `GET .../reports` lists and fetches them; the UI renders them in a reports panel.

**Improvement**

- R12. `POST /api/charts/:name/proposal` validates through `parseChart` + `lintChart` at POST time (invalid → rejected with the error), stores one pending proposal per chart as a non-YAML sidecar, and `GET`/`DELETE` serve and dismiss it.
- R13. Proposal apply (UI button and `auto` mode) snapshots the prior YAML as a timestamped backup, then routes through the chart-store update machinery under a single mutex acquisition; it refuses with 409 `live_marbles` while any marble is live and with 409 `proposal_stale` when the live YAML no longer matches the hash recorded at proposal-POST time — both leave the proposal pending.
- R14. The UI shows a banner when a proposal is pending: rationale, proposed YAML, Apply and Dismiss.

**Exposure and docs**

- R15. `/def` exposes the supervisor config (`events`, `heartbeat`, `improve`, and a `brief: true` presence flag) — new work; it is not exposed today. The `brief` text itself is omitted, matching the precedent that keeps hook `run` commands off the tailnet-readable surface (free-text a chart owner may load with operational specifics).
- R16. README documents the supervised-runs pattern end to end; CONCEPTS.md's Supervisor entry is rewritten and Run / Run report are added.

---

## Key Technical Decisions

- **Run state rides `onChange`, not events.** `Engine.submit` fires no `EngineEvent` (first event is `enter`), so idle→active detection must observe the `onChange` persist stream. The run manager keeps a per-chart `Map<marbleId, status>`; live = `queued|running|blocked`; drain = live count 0 with ≥1 exit recorded this run epoch.
- **Doorbells hook the `fireHooks` call sites via a new `onHookEvent` engine observer.** `HookEvent` (7 names, the YAML `events` vocabulary) and `EngineEvent` diverge (`start`/`leave` have no engine event; `signaled`/`retried` are not hook events). A new optional `EngineOpts.onHookEvent(event, marble, node, extra)` fired exception-safely alongside hook dispatch gives the full 7-name vocabulary with zero change to hook behavior.
- **The proposal sidecar is `<chart>.proposal.json`, never `*.yaml`.** `ChartStore.listNames()` accepts any `*.ya?ml`, so a `<chart>.proposed.yaml` sidecar would be loaded as a chart on boot/reload — and since its `name:` matches the live chart, `installRuntime` would clobber the live runtime and put two engines on one marble store. A JSON sidecar (bundling `yaml`, `rationale`, `runId`, `createdAt`) fails the extension filter by construction. (Deviation from origin's `<chart>.proposed.yaml` — hazard discovered in research.)
- **Auto-apply routes through proposal + apply, not a raw PUT.** The agent always POSTs a proposal; in `auto` mode it then calls `POST .../proposal/apply`. The daemon owns the backup (`<chart>.yaml.<timestamp>.bak` — `.bak` is invisible to `listNames`) and reuses `updateChart`'s validation/quiesce/swap machinery. One validated seam serves the UI Apply button and the agent. (Refines origin §5, which had the agent PUT raw YAML.) Two hard constraints: `Daemon.mutate()` is a non-reentrant global promise-chain mutex and `updateChart` already wraps itself in it — so `updateChart`'s body is extracted into a private lock-free helper (`updateChartLocked`), and apply takes the lock exactly once around backup → helper → sidecar-delete. And apply refuses with 409 `live_marbles` whenever ANY marble is live (stricter than `updateChart`'s dropped-node check — "no mid-run chart edits" is a hard boundary for the agent seam), plus 409 `proposal_stale` when the live YAML no longer hash-matches what the proposal was authored against.
- **Heartbeat and reaper run on the injectable `Clock` seam** (`src/scheduler.ts`), so tests drive them with `FakeClock`. Spawn/delivery retries use the existing raw unref'd `setTimeout` + `waitFor` pattern. Timer bodies are exception-safe in both halves (sync `try` + `.catch` on the promise), per `docs/solutions/architecture-patterns/safe-triggers-in-a-hot-reloadable-daemon.md`.
- **Doorbells are lossy by design — and spawn-resolve buffering does not fully close the boot window.** Tinstar's enter-prompt is raw tmux send-keys returning 200 whenever the session exists, so a prompt typed while the CLI is still booting vanishes with an OK status. Doorbells buffer until the spawn resolves, then deliver serially with bounded retry; the brief's *first instruction* is a mandatory immediate state read (`GET .../state`) so anything lost in the residual boot window is covered on arrival, and the heartbeat re-surfaces later drops. No queue persistence, no ordering guarantee.
- **Liveness is re-checked after every async hop, per chart AND per run — except the reaper.** Spawn/retry/delivery callbacks re-check `runtimes.has(chart)` and that their run epoch is still current; a session resolving after chart delete or after its epoch was superseded is stopped, not leaked. A session resolving after *its own run drained* is NOT an orphan: it still gets the buffered doorbells, the retro, and the reaper (fast-failing runs are exactly the ones the retro matters for). The reaper is exempt from the epoch-currency check — it deletes the specific session name recorded for its own run and no-ops only when chart teardown already ran, so a run N+1 starting inside the grace period cannot leave run N's session immortal. 409 stale-name recovery follows `ensureSupervisor`'s one-shot clear-and-respawn.
- **`runId` derives deterministically from the run's identity** — the oldest live marble's creation timestamp — not from spawn time. A daemon restarted mid-run recomputes the same session name, hits the 409, and reclaims the stale session via clear-and-respawn instead of orphaning an invisible one. Boot additionally sweeps stale `wc-run-<chart>-*` sessions for known charts via `getState()` (best-effort; skipped when Tinstar is down) to cover the crash-between-drain-and-reaper window. Tracking keys on the *sanitized* session name actually spawned (`[a-z0-9-]` — tmux constraint).
- **The run manager exposes its own disposal seam, registered unconditionally.** There is no `Daemon.stop()`, and the existing SIGTERM/SIGINT handler only exists when `WHOACHART_SPACE` is set — so the run manager registers its own signal disposal in `Daemon.start()` regardless of space configuration (following `watchCharts()`'s returned stop-fn pattern), wired into `deleteChart` as well; tests exercise the disposal fn directly. Disposal stops (not deletes) live run sessions best-effort and clears timers — a stopped session still holds its name, so the next boot's deterministic-runId 409 reclaim or the boot sweep finishes the job.

---

## High-Level Technical Design

Run-epoch state machine (per chart, inside the run manager):

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> active: live 0→1 — assign runId, spawn background session
    active --> active: doorbells (filtered) + heartbeat ticks
    active --> draining: live→0 with ≥1 exit — send retro, stop heartbeat, arm reaper
    draining --> idle: session self-exits or reaper deletes it
    draining --> active: new marble (new runId, new session — old run keeps draining)
    active --> idle: chart deleted — stop session, clear timers
```

Delivery and retro sequence:

```mermaid
sequenceDiagram
    participant E as Engine
    participant M as RunManager (daemon)
    participant T as Tinstar
    participant A as Agent session
    E->>M: onChange (marble queued)
    M->>T: POST /api/sessions {background:true, prompt: brief}
    Note over M: buffer doorbells until spawn resolves
    E->>M: onHookEvent blocked/failed (filtered)
    M->>T: POST /api/sessions/:name/enter-prompt {doorbell JSON}
    T->>A: prompt
    A->>M: GET state / signal agent gate / PATCH annotate
    loop every heartbeat interval
        M->>T: enter-prompt "run live — check state"
    end
    E->>M: onChange (last live marble exits)
    M->>T: enter-prompt retro instruction
    A->>M: POST report, POST proposal (+ apply when improve:auto)
    A->>A: end own session
    M->>T: DELETE session (reaper, after grace)
```

---

## Implementation Units

### U1. Schema and types: supervisor block fields

- **Goal:** `supervisor:` accepts `events`, `heartbeat`, `improve` with parse-time validation and defaults.
- **Requirements:** R6, R7
- **Dependencies:** none
- **Files:** `src/schema.ts`, `src/types.ts`, `src/lint.ts`, `tests/schema.test.ts`, `tests/lint.test.ts`
- **Approach:** Extend `supervisorSchema`: `events` as `z.array(z.enum([...HookEvent names]))` defaulting to `["blocked","failed"]` (reuse the enum literal from `hookSchema`); `heartbeat` as a string defaulting to `"10m"`, validated eagerly in `parseChart` via `everyToMs` with an `"off"` special case (mirroring the trigger `every` eager-parse comment); `improve` as `z.enum(["propose","auto","off"]).default("propose")`. Extend `SupervisorSpec` in `src/types.ts`. Add a `lintChart` advisory warning when `heartbeat: off` is set on a supervised chart that has `decider: agent` gates or a non-empty `events` filter — the lossy-doorbell design leans on the heartbeat backstop, and disabling it silently removes the only re-surface mechanism for a dropped gate doorbell.
- **Test scenarios:**
  - Bare `supervisor: {brief}` parses with defaults `events=[blocked,failed]`, `heartbeat="10m"`, `improve="propose"`.
  - `events: [enter, traverse]` accepted; `events: [bogus]` rejected at parse with a field error.
  - `heartbeat: off` accepted; `heartbeat: 5s` accepted; `heartbeat: 10x` and `heartbeat: 0m` rejected at parse (not at arm time).
  - `improve: auto` accepted; `improve: yolo` rejected.
  - `heartbeat: off` on a chart with a `decider: agent` gate → lint warning; with `heartbeat: 10m` → no warning.
- **Verification:** `bun test tests/schema.test.ts tests/lint.test.ts` green; a bad heartbeat in chart YAML 400s on register before any runtime swap.

### U2. Engine observer: `onHookEvent`

- **Goal:** The daemon can observe all seven hook-vocabulary lifecycle events without touching hook behavior.
- **Requirements:** R8 (vocabulary), R5
- **Dependencies:** none
- **Files:** `src/engine.ts`, `src/types.ts`, `tests/engineEvents.test.ts`
- **Approach:** Add optional `EngineOpts.onHookEvent(event: HookEvent, marble: Marble, node: ChartNode, extra?)` invoked at each existing `fireHooks` call site. The observer takes its own guarded snapshot (`structuredClone` inside the same try/catch that wraps the observer call, mirroring `fireHooks`' non-cloneable-context guard) — `fireHooks` early-returns before snapshotting when no hooks match, so there is no existing snapshot to reuse on hook-less charts. A throwing observer must not fail the marble — same bar as `emit`/`fireHooks`. Fires regardless of whether the chart declares `hooks:`.
- **Test scenarios:**
  - A chart run produces the expected `onHookEvent` sequence (`start`, `enter`, `leave`, `traverse`, `end`) including `blocked` at a gate and `failed` on a failing shell node.
  - A throwing `onHookEvent` observer does not change marble outcome and the run completes.
  - Observer fires on a chart with no `hooks:` block.
- **Verification:** `bun test tests/engineEvents.test.ts` green; no change to existing hook dispatch tests.

### U3. Tinstar client: `background` flag and prompt delivery

- **Goal:** Sessions can be spawned hidden and prompted after creation.
- **Requirements:** R1, R8
- **Dependencies:** none
- **Files:** `src/tinstar.ts`, `src/daemon.ts`, `tests/fakes.ts`, `tests/tinstarSessions.test.ts`
- **Approach:** Add `background?: boolean` to `SpawnSessionOpts` (forwarded automatically by the existing spread; older Tinstars ignore it — same degradation comment style as `spaceId`/`focus`). Add `enterPrompt(name, text): Promise<boolean>` to `SessionLauncher` + `TinstarClient` (`POST /api/sessions/:name/enter-prompt` with body key `prompt` — verified on the Tinstar side; `{text}` fails silently), best-effort, returns false on failure, never throws. Extend the `loggingLauncher` wrapper and the no-op fallback in `Daemon.start()`, and give `FakeLauncher` a `prompts: {session, text}[]` capture plus a failure switch for retry tests.
- **Test scenarios:**
  - `spawnSession` request body carries `background: true` when set.
  - `enterPrompt` returns false (not throws) on non-OK response and unreachable server.
- **Verification:** `bun test tests/tinstarSessions.test.ts tests/tinstar.test.ts` green.

### U4. Run manager core: lifecycle, spawn, teardown

- **Goal:** One background session per run, spawned on 0→1, recovered on boot, torn down on delete — replacing the per-chart supervisor.
- **Requirements:** R1, R2, R4, R5, R7, R10
- **Dependencies:** U1, U2, U3
- **Files:** `src/runSupervisor.ts` (new), `src/supervisor.ts`, `src/daemon.ts`, `tests/runSupervisor.test.ts` (new), `tests/supervisor.test.ts`
- **Approach:** `src/runSupervisor.ts` exports a manager owning per-chart run state (status map, live/exited tallies, current runId, sanitized session name, timers) and a disposal fn. `Daemon.buildRuntime()` wires `onChange` (status tracking) and `onHookEvent` (doorbells, U5) into it, and seeds the manager's status map from the store snapshot *before* `engine.resume()` (mirroring `view.seed`) — resumed marbles stream `onChange` during resume, so seeding after would race it; per-epoch spawn is idempotent so a duplicate 0→1 observation can never produce a second session. `runId` = oldest live marble's creation epoch (deterministic — boot recovery recomputes the same session name and the 409 path reclaims the pre-restart session); boot also sweeps stale `wc-run-<chart>-*` sessions via `getState()`, best-effort. `deleteChart` and an *unconditionally registered* SIGTERM/SIGINT hook (the existing handler only exists under `WHOACHART_SPACE`) call disposal: stop sessions best-effort, clear timers. `updateChart` re-seeds the status map from the swapped runtime without touching the session; the running run keeps its spawn-time supervisor config (heartbeat/events/improve), and a `supervisor:` block added mid-run attaches at the next run. Spawn mirrors `ensureSupervisor`: liveness re-check in `attempt()`, one-shot 409 clear, unref'd retry timer. Orphan teardown on spawn-resolve distinguishes outcomes: chart deleted or epoch superseded → stop the orphan; own run drained while spawning → deliver buffered doorbells + retro and arm the reaper (fast-failing runs must still get their retro). Rewrite `buildSupervisorBrief` → run-scoped brief (identity + runId, mandatory immediate state read as the first instruction, agent-gate-only rule, doorbell format with marble context/error framed as untrusted data, annotate + escalation recipes, retro contract, improve-mode authority) using `publicUrl`. Remove `ensureSupervisor`/`stopSupervisor`/`supervisors`; migrate `tests/supervisor.test.ts` to the new lifecycle.
- **Execution note:** characterization first — port the existing supervisor tests (spawn-after-delete orphan, 409 recovery, space placement) onto the new manager before deleting the old code path.
- **Test scenarios:**
  - Submit on an idle chart with `supervisor:` → exactly one spawn with `background: true`, `focus: false`, resolved space id, brief containing the agent-gate ids and runId; no spawn without `supervisor:` or without a launcher.
  - Two marbles submitted back-to-back → still one session (0→1 fires once).
  - Boot with live marbles already in the store → spawn for the in-flight run.
  - Chart delete mid-run → session stopped, timers cleared; spawn resolving after delete → orphan stopped.
  - 409 stale name → delete + respawn once; second 409 falls to the retry timer.
  - Daemon restart mid-run (new manager over same store) recomputes the same session name from the oldest live marble.
  - Single marble fails before a gated FakeLauncher resolves the spawn → the resolved session still receives the buffered doorbell and exactly one retro.
  - A resumed marble that exits during `engine.resume()` neither double-spawns nor corrupts the drain tally.
  - Hot-reload mid-run → no new spawn, session untouched, status map re-seeded (drain still detected after reload).
  - Disposal fn (SIGTERM path) with a live run → session stopped best-effort, timers cleared, no unhandled rejection.
  - Launcher that always rejects → engine still runs the marble to completion (unsupervised run, log line).
- **Verification:** `bun test tests/runSupervisor.test.ts tests/supervisor.test.ts` green; full suite green.

### U5. Doorbell, heartbeat, drain retro, reaper

- **Goal:** Filtered events reach the session promptly; the run drains into a retro; nothing lingers.
- **Requirements:** R3, R8, R9, R10
- **Dependencies:** U2, U4
- **Files:** `src/runSupervisor.ts`, `tests/runSupervisor.test.ts`
- **Approach:** `onHookEvent` filtered by the chart's `events` builds a compact JSON doorbell (`{whoachart:"doorbell", event, marble, node, decider, error?}` + state-URL line). ALL prompt kinds — doorbells, heartbeats, the retro — flow through ONE serial per-session delivery queue with bounded retry (Tinstar's send-keys types text, sleeps, then sends Enter; concurrent sends interleave into garbage). Doorbells buffer until the spawn resolves; when flushing a large backlog, collapse everything older than the last few into one "N earlier events — check state" line (one agent turn per doorbell is real token spend). Dropped doorbells are tolerated (heartbeat backstop); the retro is the exception — it retries through the same queue, logs a warning when retries exhaust, and the reaper stays armed regardless. Retro contract additionally tells the agent to GET any existing pending proposal before overwriting and note the supersession in its report. Heartbeat: `Clock.setTimer` self-rescheduling loop (per `Scheduler.repeat`'s cancelled-flag pattern) while live, body exception-safe both halves. Drain (from U4's status tracking): send retro prompt (report contract, proposal contract per `improve`, "then end your session"), stop heartbeat, arm reaper on the `Clock` (default 15 min, fixed constant) that `deleteSession`s a lingering session. All timers unref'd and cleared on teardown; doorbell/heartbeat callbacks no-op when the run epoch has moved on — the reaper does NOT epoch-check (it reaps its own recorded session name; see KTDs).
- **Test scenarios:**
  - Marble blocks at a `decider: agent` gate → one doorbell with `event: blocked` and the decider; `traverse` fires no doorbell under the default filter; `events: [traverse]` makes it fire.
  - Doorbell raised before spawn resolves is delivered after it resolves (gated FakeLauncher).
  - `enterPrompt` failing N times → doorbell dropped without unhandled rejection; subsequent doorbells still attempt.
  - FakeClock advance by heartbeat period k times → k heartbeat prompts; none after drain; `heartbeat: off` → zero.
  - Last marble exits → exactly one retro prompt (mentions report + proposal per improve mode); reaper fires after grace → `deleteSession`; session already gone → no error.
  - Retro delivery: `enterPrompt` fails twice then succeeds → exactly one retro delivered; fails through all retries → warning logged, reaper still fires.
  - All-marbles-failed run still drains and gets a retro.
  - A chart with `supervisor:` that never receives a marble → zero prompts, zero retro, zero spawns.
  - Run N drains, run N+1 spawns within the grace → run N's reaper still deletes run N's session; run N+1's session untouched.
  - Chart delete between drain and reaper → reaper no-ops.
- **Verification:** `bun test tests/runSupervisor.test.ts` with FakeClock; full suite green.

### U6. Control API: run reports

- **Goal:** The agent can persist a per-run report; humans can list and read them.
- **Requirements:** R11
- **Dependencies:** none (U4/U5 consume via brief only)
- **Files:** `src/daemon.ts`, `src/controlApi.ts`, `tests/controlApi.test.ts`
- **Approach:** `POST /api/charts/:name/report` (`writeGate`, body `{runId, markdown}`, size-capped) writes `<chart>.reports/run-<runId>.md` anchored in the daemon's charts dir — the store dir the daemon owns and can write, NOT "next to the chart file" (boot-listed charts may live in read-only locations like `examples/`); the directory fails the `*.ya?ml` filter, safe from `listNames`. `runId` is validated against `^[a-z0-9-]+$` before ANY fs op, on both the POST write and the GET read path — it is client-supplied and spliced into a filesystem path, the exact traversal `assertSafeChartName` exists to block for chart names. `GET /api/charts/:name/reports` lists `{runId, mtime}`; `GET /api/charts/:name/reports/:runId` returns the markdown. Routes slot into the existing `p[3]` positional matching; errors via `ChartError`. `deleteChart` keeps the reports dir by default and removes it only with `purge=true`, matching the marble-store "KEPT for audit" convention.
- **Test scenarios:**
  - POST stores the file; GET list shows it; GET single returns the content; unknown chart → 404-shaped `ChartError`.
  - POST from a non-loopback `resolveAddr` → rejected by `writeGate`.
  - `runId` of `../../evil` (POST and GET) → 400, no fs access outside the reports dir.
  - Oversized markdown → 400; missing `runId` → 400.
  - Chart delete without purge keeps the reports dir; `purge=true` removes it.
  - A report for chart `a` is not visible under chart `b`.
- **Verification:** `bun test tests/controlApi.test.ts` green.

### U7. Control API: proposal store, apply, and `/def` exposure

- **Goal:** Validated improvement proposals persist, apply safely with a backup, and the supervisor config is visible in `/def`.
- **Requirements:** R12, R13, R15
- **Dependencies:** U1
- **Files:** `src/daemon.ts`, `src/chartStore.ts`, `src/controlApi.ts`, `tests/controlApi.test.ts`, `tests/chartStore.test.ts`, `tests/daemonControl.test.ts`
- **Approach:** `POST /api/charts/:name/proposal` (`writeGate`, body `{yaml, rationale, runId}`): `parseChart` → name-match check (proposal `name:` must equal the target chart) → `lintChart` (advisory, returned) → atomic write `<chart>.proposal.json` anchored in the charts dir (one pending per chart; overwrite), recording a hash of the then-current chart YAML. `GET` returns it; `DELETE` dismisses. `POST /api/charts/:name/proposal/apply` (`writeGate`): `mutate()` is a NON-REENTRANT global promise-chain mutex and `updateChart` already wraps itself in it — extract `updateChart`'s body into a private lock-free `updateChartLocked`; `updateChart` becomes `mutate(() => updateChartLocked(...))` and apply becomes a single `mutate(() => { refuse if any marble live (409 live_marbles); refuse if live YAML hash ≠ recorded hash (409 proposal_stale); backup to <chart>.yaml.<timestamp>.bak; updateChartLocked; delete sidecar })` — one lock acquisition makes backup+swap+sidecar-delete atomic. Both 409s leave the proposal pending. `deleteChart` removes any pending proposal unconditionally (pending state, not audit data). Add `supervisor` to `ChartDef` in `Daemon.def()` as `{events, heartbeat, improve, brief: true}` — the brief TEXT is omitted, matching the hook-`run` redaction precedent.
- **Test scenarios:**
  - Valid proposal stored and served; invalid YAML → 400 carrying the parse error; mismatched `name:` → 400.
  - The stored sidecar is NOT listed by `ChartStore.listNames()` and survives `loadNewCharts()` without spawning a runtime (regression for the clobber hazard).
  - Apply: backup file exists with the pre-apply content, chart hot-reloaded, sidecar cleared; `.bak` not listed by `listNames`.
  - Apply while ANY marble is live → 409 `live_marbles`, proposal still pending, original chart intact.
  - Chart YAML edited (raw PUT) after proposal POST → apply returns 409 `proposal_stale`, manual edit intact, proposal still pending.
  - Apply does not deadlock: a concurrent `submit` issued during apply completes after it (single-lock regression).
  - Dismiss deletes the sidecar; apply with no pending proposal → 404-shaped error.
  - `/def` includes `{events, heartbeat, improve, brief: true}` for a supervised chart, omits the block otherwise, and never contains the brief text.
- **Verification:** `bun test tests/controlApi.test.ts tests/chartStore.test.ts tests/daemonControl.test.ts` green.

### U8. UI: reports panel and proposal banner

- **Goal:** Reports and pending proposals are visible and actionable in the chart UI.
- **Requirements:** R11, R14
- **Dependencies:** U6, U7
- **Files:** `src/ui/public/reportsPanel.js` (+ `.d.ts`), `src/ui/public/proposalBanner.js` (+ `.d.ts`), `src/ui/public/app.js`, `tests/uiReportsPanel.test.ts`, `tests/uiProposalBanner.test.ts`
- **Approach:** Two self-contained modules following `lintPanel.js`'s construction (guarded `injectStyles`, scoped class, `escHtml` on every interpolation, merge-minimal app.js touch) but with distinct placements: the reports panel is a corner panel offset from the existing lintPanel/legend overlays (no DOM overlap with the two modules already anchored top-left), while the proposal banner is a full-width top-of-canvas bar — it is actionable, not advisory, and must not blend into the corner-panel treatment used for lint warnings. Both poll on their own chained timers (not `setInterval`): the reports panel re-fetches `GET reports` so a report written by an overnight run appears without a page reload (the feature's core flow), the banner re-fetches `GET proposal`; both rebuild-from-latest on open and unmount cleanly. Reports list renders newest-first, capped to the last 20 (mirroring the dead-letter tray's slice pattern); older runs stay reachable via the per-runId GET. Apply/Dismiss disable themselves while a request is in flight (mirroring app.js's disable-on-submit guard) and the banner is removed immediately on a successful Apply rather than waiting for the next poll tick; a 409 (`live_marbles` or `proposal_stale`) is surfaced inline and the banner persists. All fetch/link URLs relative — never root-relative — per `docs/solutions/ui-bugs/root-relative-urls-escape-the-tinstar-widget-proxy.md`; copy the "Tinstar-proxy regression" assertion pattern from `tests/uiCollection.test.ts`.
- **Test scenarios:**
  - Happy-dom: panel renders a fetched report list newest-first, capped at 20; empty list → no mount; markdown renders escaped (`<script>` in a report body stays inert).
  - A report appearing in a later poll tick gets rendered (no reload).
  - Banner appears when a proposal lands mid-session (poll tick), shows rationale + YAML, disappears on dismiss and immediately on successful Apply.
  - Apply failure with `live_marbles` or `proposal_stale` shows the refusal, banner persists; buttons disabled while the request is in flight.
  - Regression: no emitted URL starts with `/`.
- **Verification:** `bun test tests/uiReportsPanel.test.ts tests/uiProposalBanner.test.ts` green.

### U9. Documentation

- **Goal:** The pattern is documented in the project's own vocabulary.
- **Requirements:** R16
- **Dependencies:** U1–U8 (documents shipped behavior)
- **Files:** `README.md`, `CONCEPTS.md`
- **Approach:** README gains a "Supervised runs" section: the AI-supervised-RPA story end to end (trigger → run → background supervisor → gates/exceptions → report → improvement), the new `supervisor:` fields with defaults, env expectations (`WHOACHART_AGENT_SPACE`, `TINSTAR_URL`), the token-cost warning for chatty `events`, the `heartbeat: off` un-backstopped-drop caveat, and an explicit caution that `improve: auto` does not belong on charts that ingest untrusted external content (webhook payloads, third-party API responses) — the improving agent reads that content, and auto mode applies its YAML with no human gate. CONCEPTS.md: rewrite Supervisor (per-run, background, retro), add Run report; the Run entry already landed with this plan.
- **Test scenarios:** Test expectation: none — documentation only.
- **Verification:** Docs match shipped behavior; no stale references to the long-lived supervisor.

---

## Scope Boundaries

- **No human-gate authority; `decider` stays advisory** (prompt-level, not sink-enforced) — unchanged from the 2026-06-29 design.
- **No mid-run chart edits** — improvement happens at drain; refuse-on-occupied guards the collision anyway.
- **No new notification machinery** — escalation is the mutable Tinstar background property; agent-level wedges already break through Tinstar's inbox.
- **No cross-run agent memory** — knowledge accumulates in reports and applied improvements, not conversations.
- **No doorbell queue persistence or ordering guarantees** — lossy by design, heartbeat backstop.

### Deferred to Follow-Up Work

- Backup and report retention (`.bak` files and `<chart>.reports/` accumulate; prune-to-last-N later if it bothers anyone).
- Configurable reaper grace (fixed 15-min constant for now; a knob needs schema + validation).
- Marble/node id click-through links from rendered run reports into the existing drawer.
- Auto-retry of a pending proposal after the colliding run drains (v1: it waits for the next retro or a human).
- `docs/solutions/` capture of the Tinstar session gotchas (kickoff-prompt-in-create, 409 stale-name, send-keys-200-while-booting) once this ships.
- Per-chart mutation locks (existing daemon-wide `mutate()` TODO — untouched here).
- Server-side `?q=` for reports search, richer proposal diff view.

---

## Risks & Dependencies

- **Running Tinstar must include `feat/background-sessions`** for hidden spawning and enter-prompt targeting background sessions (restarted and verified live on this machine 2026-07-04); older Tinstars degrade to visible sessions.
- **Doorbell delivery is best-effort.** If Tinstar's enter-prompt queues input oddly while an agent is mid-turn, the message lands as the next user message — acceptable, but verify end-to-end during implementation.
- **Retro cost:** every run spawns a Claude session; charts with high-frequency triggers pay per run. Documented in README; `supervisor:` is opt-in per chart.
- **Two sessions can briefly coexist** (draining retro + next run). Tracking is per-run-epoch keyed, so this is by design, but tests must cover the overlap.

---

## Acceptance Examples

- AE1. Given an idle chart with `supervisor: {brief}` and a `decider: agent` gate, when a trigger submits a marble that blocks at the gate, then one background session exists, has received one `blocked` doorbell, and no doorbell fired for `traverse`.
- AE2. Given a run whose last marble just exited, when the drain is detected, then the session receives exactly one retro prompt, the heartbeat stops, and after the reaper grace the session is deleted if still present.
- AE3. Given a stored proposal for chart `jira`, when the daemon reloads its chart dir, then no runtime named `jira.proposal` (or any clobber of `jira`) exists.
- AE4. Given `improve: auto` and a pending proposal, when apply is called while any marble is live, then the API returns 409 `live_marbles`, the live chart is unchanged, and the proposal remains pending.
- AE5. Given a pending proposal and a chart YAML manually edited after the proposal was stored, when Apply is clicked, then the API returns 409 `proposal_stale`, the manual edits survive, and the banner surfaces the refusal.

---

## Sources & Research

- Origin spec: `docs/superpowers/specs/2026-07-04-supervised-runs-design.md` (decisions and rationale); Tinstar-side contract: tinstar repo `docs/brainstorms/2026-07-02-background-sessions-requirements.md`.
- Prior art to mirror: `ensureSupervisor`/`stopSupervisor` and `ensureWidgetLoop` in `src/daemon.ts` (liveness re-check, 409 one-shot clear, orphan teardown, unref'd retry); `Scheduler.repeat` in `src/scheduler.ts` (Clock seam, cancelled flag, error routing); `watchCharts` stop-fn (disposal seam); `Engine.fireHooks` (exception-safe fire-and-forget).
- Binding learnings: `docs/solutions/architecture-patterns/safe-triggers-in-a-hot-reloadable-daemon.md` (parse-time validation, exception-safe timers, liveness after async); `docs/solutions/performance-issues/subprocess-timeout-not-bounded-by-stream-drain.md` (nothing at the drain/quiesce point may await unbounded work); `docs/solutions/ui-bugs/root-relative-urls-escape-the-tinstar-widget-proxy.md` and `docs/solutions/ui-bugs/tiled-live-view-iframes-keep-polling-when-hidden.md` (UI units).
- Test harness conventions: `tests/supervisor.test.ts` (FakeLauncher/FakeCanvas + `waitFor`), `tests/scheduler.test.ts` (FakeClock advance-once-per-call gotcha), `tests/uiLintPanel.test.ts` (happy-dom), `tests/controlApi.test.ts` (`resolveAddr` loopback seam).
