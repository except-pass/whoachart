# whoachart supervised runs: per-run background supervisor

**Date:** 2026-07-04
**Status:** Design approved; ready for planning
**Supersedes/extends:** the supervisor section of `docs/superpowers/specs/2026-06-29-automation-ergonomics-triggers-supervisor-design.md` — the `supervisor:` block keeps its name but changes meaning (see §1).
**Companion:** Tinstar's background-sessions feature (`tinstar` repo, `docs/brainstorms/2026-07-02-background-sessions-requirements.md`), which names whoachart as its motivating case and leaves hook delivery + exit-condition logic to us.

## Problem

Today's supervisor is one always-on, *visible* Tinstar session per chart: it spawns the moment the chart loads, idles forever, polls the control API when prompted, and is explicitly forbidden from editing the chart. That shape has three costs:

1. **Canvas clutter for machinery.** A supervisor is not a collaborator; nobody looks at its card. Tinstar's new `background: true` session property (born hidden from canvas/hierarchy/inbox, still fully commandable, attention breaks through on wedge) exists precisely for this.
2. **Poll-driven means slow or wasteful.** The agent either burns tokens polling an idle chart or sleeps through the moment a marble blocks at its gate.
3. **No improvement loop.** The pattern we actually want is AI-supervised RPA: a trigger kicks off a run, an agent supervises it end-to-end, surfaces exceptions a human should see, and *improves the chart* from what it observed. Today's supervisor is forbidden from the last step and has no natural moment for it.

This design replaces the supervisor lifecycle with an ephemeral **per-run background session**: spawned when the chart goes active, fed decision/exception doorbells plus a heartbeat, and — when the run drains — writing a run report, proposing (or applying) chart improvements, and exiting itself.

## Goals

- A chart's `supervisor:` block declares the whole supervised-run flow: brief, doorbell event filter, heartbeat cadence, and improvement authority.
- The supervising session is invisible by default (Tinstar `background: true`), placed in `WHOACHART_AGENT_SPACE`, and never outlives its run by more than a grace period.
- Decision moments (marble blocked at a `decider: agent` gate) and exceptions (marble failed) reach the agent within seconds via push, with a periodic heartbeat as the backstop for anything dropped.
- Routine exceptions land where the run's evidence lives: marble annotations plus a per-run markdown report in the whoachart UI. Urgent exceptions escalate by the agent flipping its own session visible (Tinstar's mutable background property) so it surfaces in the user's hierarchy/inbox.
- Chart improvement is tiered: `propose` (default) produces a validated proposal a human applies from the UI; `auto` lets the agent apply directly through the existing chart-store guardrails; `off` disables it.
- Existing charts with a bare `supervisor: {brief}` get the new behavior with defaults on reload — no migration.

## Non-goals

- **No human-gate authority.** The hard rule stands: the agent may signal only `decider: agent` gates, never human/unset ones. `decider` remains advisory (prompt-level), not sink-enforced — unchanged from the 2026-06-29 design.
- **No mid-run chart edits.** Improvement happens at drain time (propose or apply). The refuse-on-occupied hot-reload guard makes mid-run auto-apply fail safely anyway, but the brief directs the agent to retro-time edits only.
- **No new notification machinery.** No push notifications, no canvas artifacts. Escalation is self-promotion to visible; Tinstar's inbox does the rest.
- **No cross-run agent memory.** Each run's supervisor is a fresh session. Cross-run knowledge accumulates in run reports and in the chart itself (via applied improvements), not in a long-lived conversation.
- **No worker pooling or concurrency scaling.** One supervisor per run; a chart has at most one live run at a time by definition (run = the live-marble epoch), though a draining run's retro may briefly overlap the next run's supervisor.

## Key decisions (from brainstorm)

1. **Per-run, ephemeral** — spawn on idle→active, retro + self-exit on drain. (Rejected: long-lived per-chart — unbounded context, no retro moment; layered both — two agents per chart.)
2. **Doorbell + heartbeat** — push decision/exception events; daemon-driven periodic nudge while live. (An idle Claude session cannot wake itself, so "periodic poll" is necessarily a daemon nudge.)
3. **Tiered improvement, propose by default** — `improve: propose | auto | off`.
4. **Exceptions**: marble annotations + run report (routine); self-promote to visible (urgent). No push notification, no canvas artifact.
5. **Replace `supervisor:` outright** — same YAML key, new semantics; the always-on visible session is gone.

## 1. Run model and session lifecycle

A **run** is emergent, not declared: it starts when a chart's live-marble count (`queued`/`running`/`blocked`) transitions 0→1, and **drains** when it returns to 0 with at least one marble exited (`done`/`failed`). This matches the Tinstar brainstorm's exit condition ("no marbles are live and at least one has exited"). A marble parked at a human gate keeps the run live indefinitely — that is correct; the heartbeat continues and the agent can escalate an aged-out gate.

A new daemon module (`src/runSupervisor.ts`) owns the lifecycle, structurally a sibling of `ensureWidgetLoop`/the old `ensureSupervisor` (injectable `SessionLauncher`, retry timers, fire-and-forget Tinstar calls):

- **Spawn.** On idle→active for a chart with `supervisor:`, spawn `wc-run-<chart>-<runId>` with `background: true`, `focus: false`, `spaceId` = resolved `WHOACHART_AGENT_SPACE`, and the kickoff brief in the create body (a separate prompt POST races CLI boot). `runId` must be collision-safe across daemon restarts (epoch-derived or equivalent) — the 409 stale-session-clear pattern remains as backstop.
- **Boot recovery.** On daemon boot, a chart with live marbles in the store (disk is authoritative) gets a supervisor spawned for the in-flight run. Runs do not go unsupervised because the daemon restarted.
- **Drain.** When the run drains, the daemon sends the **retro instruction** (see §5) via prompt. It does not kill the session — exit logic belongs to the agent (Tinstar design decision).
- **Reaper.** If the session still exists after a grace period (default 15 min) past the retro instruction, the daemon deletes it. Teardown on chart delete stops/deletes any live run supervisor immediately.
- **Hot-reload mid-run.** The running supervisor keeps its session. Its brief's gate list may go stale; the brief states the control API is the source of truth.

Everything here is off the critical path: a down/stale Tinstar means an unsupervised run — never a wedged engine, quiesce, or marble.

## 2. YAML surface

```yaml
supervisor:
  brief: |            # appended to the built-in kickoff brief
    Draft replies conservatively; escalate anything legal-related.
  events: [blocked, failed]   # doorbell filter (default shown); subset of HookEvent
  heartbeat: 10m              # periodic nudge while live; "off" disables; default 10m
  improve: propose            # propose (default) | auto | off
  cli_template: "Claude (multi-agent)"   # existing field, unchanged
  project: whoachart                     # existing field, unchanged
```

All new fields are validated at parse time in `parseChart` (zod), per the project invariant — a bad `heartbeat` or unknown event name is rejected before any runtime swap, never thrown inside a timer. `events` accepts any of the seven `HookEvent` names; the default is `[blocked, failed]`.

## 3. Event delivery: doorbell + heartbeat

**Doorbell.** For each engine event matching the chart's `events` filter, the daemon delivers a compact JSON prompt to the session via Tinstar's `POST /api/sessions/:name/enter-prompt`:

```json
{"whoachart":"doorbell","event":"blocked","chart":"jira-morning","marble":"m-42","node":"approve","decider":"agent","error":null}
```

plus one line pointing at the control API (`GET <base>/api/charts/<name>/state` etc.) as the source of truth. The doorbell is a wake-up + summary, not the state itself — the agent reads current state before acting, so stale or duplicate doorbells are harmless.

**Delivery semantics.** Fire-and-forget with a small bounded retry (delivery can fail while the CLI is still booting). No queue, no ordering guarantee; the heartbeat is the backstop for anything dropped. A doorbell must never block or throw into the engine's step loop — same exception-safety bar as hooks.

**Heartbeat.** While the run is live, a daemon timer (per-run, unref'd, cleared on drain/teardown) sends every `heartbeat` interval: "run still live — check state; act only if something needs you; do nothing otherwise." This catches dropped doorbells, wedged marbles that never fired an event, and aged-out human gates.

**Gate rule.** A `blocked` doorbell includes the node's `decider`. The built-in brief keeps today's hard prohibition: the agent MAY signal only `decider: agent` gates (`POST .../marbles/<id>/signal`), and must leave human/unset gates alone (it may annotate them, and may escalate one that has aged out).

## 4. Exceptions

- **Routine** (retried-and-recovered failures, odd-but-handled states): the agent annotates the affected marble via the existing annotate endpoint (`PATCH .../context`, deep-merge, no-advance) so the evidence shows in the marble drawer.
- **Run report**: at retro time the agent writes a markdown report — what ran, what it decided at gates, exceptions and how they were handled, improvement observations — via a new `POST /api/charts/:name/report` (body: `{runId, markdown}`). The daemon stores it in the chart store dir as `<chart>.reports/run-<runId>.md` and serves `GET /api/charts/:name/reports` (list + fetch). The UI gains a lightweight reports panel (lintPanel-style, rendered with the existing escape-first `markdown.js`).
- **Urgent** (failed marble it cannot retry, wedged run, human gate aged out): the agent flips its own session visible via Tinstar's mutable background property (the brief includes the exact command, using the session's own name). It then appears in the user's hierarchy/inbox as a session asking for help — Tinstar-native escalation, zero new machinery. Agent-level wedges (permission prompt, harness death) already break through Tinstar's inbox without our help.

Report/proposal writes ride the existing trust surface: loopback-only, like every other chart write. The supervisor runs on the same machine, so this costs nothing; revisit before multi-user (same caveat as the rest of the control plane).

## 5. Improvement loop

The retro instruction sent at drain tells the agent: review the run (its own transcript + the control API + its annotations), write the run report (§4), then per `improve:`:

- **`propose`** (default): `POST /api/charts/:name/proposal` with `{yaml, rationale}`. The daemon validates through `parseChart` + `lintChart` **at POST time** — an invalid proposal is rejected with the error so the agent can fix and resubmit; a proposal that cannot parse is never stored. Stored as `<chart>.proposed.yaml` + rationale alongside the chart (exactly one pending proposal per chart; a new one overwrites, noted in the run report). The UI shows a dismissible banner: rationale, proposed YAML, **Apply** (routes through the existing PUT/hot-reload path, including refuse-on-occupied) and **Dismiss** (deletes the proposal). `GET /api/charts/:name/proposal` serves it.
- **`auto`**: the agent PUTs the updated YAML directly through the existing chart-store API. Guardrails: parse + lint validation, refuse-on-occupied hot-reload (harmless at drain — nodes are empty; a collision with a just-started next run is refused and the agent falls back to a proposal), and the daemon snapshots the prior YAML as a timestamped backup in the store dir before any supervisor-applied change. The run report records the diff and why.
- **`off`**: the retro instruction covers the report only; the brief contains no improvement authority.

Then: end your own session. (The reaper cleans up if it doesn't.)

## 6. Edge cases

- **Next run starts during retro:** different runId → different session; they briefly coexist. Auto-apply colliding with the new run is refused by the occupied-node guard; the agent files a proposal instead.
- **Older Tinstar without `background` support:** unknown create-body field is ignored → the session spawns visible but fully functional. Same degradation style as widget/space placement. (Operational note: the currently *running* Tinstar predates the feature and needs a restart to pick up `feat/background-sessions`.)
- **Tinstar down at spawn time:** retry loop (existing supervisor pattern); if it stays down the run proceeds unsupervised and a log line says so.
- **All marbles failed:** that still drains (≥1 exited) — retro runs, which is exactly when a report and improvement matter most.
- **`events` includes chatty events (`enter`/`traverse`):** allowed but not default; the docs warn about per-event token cost.

## 7. What replaces what

- `buildSupervisorBrief` → rewritten for the run-scoped brief (identity, authority rules, doorbell format, escalation command, retro contract).
- `ensureSupervisor`/`stopSupervisor` + the `supervisors` map in `daemon.ts` → replaced by the run-supervisor manager keyed by chart, tracking the live run's session + timers.
- Schema: `supervisor` block gains `events`, `heartbeat`, `improve`; existing fields keep their meaning.
- `/def` continues to expose the supervisor block (it holds no secrets); reports/proposal get their own GETs.

## 8. Testing

House pattern: inline charts, real `Engine`/`Daemon`, fake `SessionLauncher` extended to capture prompt deliveries. Cover the failure shapes, not just the happy path:

- Spawn on 0→1; no spawn without `supervisor:`; spawn on boot with live marbles in the store.
- Doorbell: filter respected; payload shape; delivery failure retried; engine never blocked by a rejecting launcher.
- Heartbeat: fires while live, stops on drain and on chart delete; `off` disables.
- Drain: retro instruction sent once; reaper deletes a lingering session; no retro for a chart that never had a live marble.
- Proposal: invalid YAML rejected at POST with the parse error; valid stored + served; Apply hot-reloads; Dismiss deletes.
- Auto: backup written before PUT; occupied-node collision surfaces the store error.
- Teardown: chart delete mid-run stops session, clears timers; daemon stop quiesces cleanly with a live run.

## 9. Documentation

- README: a "Supervised runs" section documenting the pattern end to end — trigger fires → run → background supervisor → gates/exceptions → report → improvement — as whoachart's AI-supervised-RPA story, plus the new `supervisor:` fields and env expectations.
- CONCEPTS.md: rewrite the Supervisor entry (per-run, background, retro); add Run and Run report to the vocabulary.
- `docs/solutions/`: after implementation, capture the enter-prompt boot-race + heartbeat-backstop pattern if it bites.
