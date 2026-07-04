---
title: "AI-supervised background sessions: lifecycle and delivery gotchas"
date: 2026-07-04
category: architecture-patterns
module: daemon
problem_type: architecture_pattern
component: background_job
severity: high
applies_when:
  - "Spawning a hidden background agent session per unit of work (a run) and managing its whole lifecycle from a daemon"
  - "Pushing prompts/commands to an already-running agent CLI session (tmux send-keys or equivalent) rather than only at spawn"
  - "Deriving a stable session identity from a domain object's property to reclaim it across restarts"
  - "Letting an agent author config/code the daemon then executes (chart YAML, a proposal), stored as a sidecar file"
  - "Exposing new HTTP routes on a loopback+tailnet trust surface, or adding an observer tap on a critical persistence path"
related_components:
  - service_object
tags:
  - background-agent
  - tinstar
  - session-lifecycle
  - send-keys
  - loopback
  - sigterm
  - prompt-injection-of-machinery
---

# AI-supervised background sessions: lifecycle and delivery gotchas

## Context

whoachart's "supervised runs" feature spawns one hidden Tinstar agent session per run of a chart: the daemon watches the run, pushes the agent decision/exception events, and at drain the agent writes a report and proposes an improvement to the chart. Building the lifecycle (spawn → deliver → drain → reap) surfaced a cluster of traps that a single-shot "spawn an agent and prompt it" mental model misses. Several were caught only by an adversarial multi-agent review *after* the happy path was green and tested. This captures the six that generalize to any daemon that manages background agent sessions as machinery.

This pattern **builds on** [safe-triggers-in-a-hot-reloadable-daemon](safe-triggers-in-a-hot-reloadable-daemon.md) (parse-time config validation, exception-safe timer bodies, liveness re-check after every async hop) — those rules are assumed here, not repeated. The traps below are the ones *specific to background agent sessions* that safe-triggers doesn't cover.

## Guidance

### 1. Prompting a still-booting agent CLI silently drops the message

An agent "session" backed by tmux + a CLI (Claude Code, etc.) accepts a prompt via **send-keys**: type text, sleep, press Enter. The spawn/create call resolves when the *session and pane* exist — seconds **before** the CLI is at its prompt. A prompt delivered in that window is typed into a booting shell and vanishes, and the HTTP call returns **200** — there is no failure signal to retry on.

- Treat post-spawn prompt delivery as **lossy**, never fire-once-and-trust.
- Put anything **boot-critical** in the session's **create-body/kickoff prompt**, which rides the CLI's launch argv (the one channel guaranteed to be seen). In whoachart the retro instruction for a run that already drained before its session finished spawning is folded into the create-body brief, not sent as a follow-up prompt.
- Give the agent a **mandatory first action** ("before anything else, GET the current state") so a doorbell lost in the boot window is recovered on arrival.
- Back lossy pushes with an independent **heartbeat/poll** the agent can't miss. An idle agent session cannot wake itself, so the heartbeat is a *daemon-driven* nudge, not agent-side polling.

### 2. A deterministic session id derived from a domain property collides across retry

To reclaim a background session after a daemon restart (a stopped session keeps its name and 409s a same-name create → clear-and-respawn), the id must be **deterministic**: recompute the same name from authoritative state. whoachart derived it from the run's **oldest live marble's `createdAt`**. The trap: **retry re-queues the same object with its original `createdAt`**, so retrying a failed unit *after its run drained* recomputes the **drained run's exact session name**. The new run's spawn then 409s into deleting the old run's session mid-retro, and the old run's still-armed reaper later deletes the *new* run's live session.

- When a new epoch's computed session name equals a still-draining previous epoch's, **disarm the old epoch's reaper and mark it reaped before spawning** (the 409 clear reclaims the name physically anyway).
- Make the reaper delete **its own recorded session name** and add an **ownership check** (skip if a newer live epoch holds that name) — don't gate it only on "is this epoch current," which is false exactly when the collision happens.
- Prefer id precision that back-to-back units won't collide on (ms over seconds), and know that any property surviving retry (`createdAt`, a content hash) can still collide — the reaper-disarm is the real fix, not the id.

### 3. Agent-authored config stored as a sidecar can be loaded as real config and clobber the runtime

The agent proposes a full replacement chart YAML, stored on disk pending human/auto apply. The daemon's chart store treats *the on-disk `*.ya?ml` set as the registry* — so a `<chart>.proposed.yaml` sidecar would be **boot-loaded and hot-picked-up as a live chart** whose `name:` matches the real chart, installing a second runtime on the same store (two engines, one marble store — the exact hazard the store's own comments warn about).

- Store agent-authored config in a form the registry's own glob **cannot** match: a `.json` sidecar (bundling the YAML string + metadata), or a subdirectory (directories fail the `*.ya?ml` filter). Never reuse the registry's own extension for pending/backup artifacts.
- Same rule for timestamped backups: `.yaml.<ts>.bak`, not `.yaml`.
- Add a **regression test** that the sidecar is invisible to the registry's `listNames()` and survives a rescan without spawning a runtime.

### 4. A GET that returns raw agent-authored config must be loopback-gated — even though it's a read

The daemon redacts secret-bearing config from its tailnet-reachable `/def` (hook `run` commands, credentialed headers) precisely because the surface is loopback+tailnet. A new `GET /proposal` returned the **raw proposed chart YAML** — which carries the *same class* of content (`run` commands, secrets) — verbatim to any tailnet peer, undermining the redaction one route over.

- A read endpoint that serves **raw config the sibling redacted endpoint protects** must ride the **write (loopback-only) gate**, not the base read gate. "It's only a read" is not the axis; "does it expose code/secrets" is.
- Corollary for the writers: the agent's own report/proposal writes are loopback-gated, so point the agent's API base at **loopback (baseUrl), not the public/tailnet URL** — the session runs on the daemon's host, and a tailnet `PUBLIC_URL` (set for browsers) would source the agent's writes from the tailnet IP and 403 them.

### 5. An observer tap on the persistence critical path must be exception-guarded

Detecting the run's start (live-count 0→1) required tapping the engine's `onChange` (persist) stream, because the "submit" verb fires no event — the first event is `enter`. But `onChange` runs **synchronously inside `step()`'s try/catch, which marks the marble FAILED on any throw**. A throw in *supervisor bookkeeping* (building a brief, parsing a timestamp) would then mislabel a real unit of work as failed.

- Any observer wired onto a critical persistence/step path must be wrapped so **a throw in observational machinery can never fail the observed work** — mirror the guard the sibling hook-dispatch path already uses.
- Wire the observer **only when the feature needs it** (whoachart passes it only for charts with a `supervisor:` block) — an unconditional observer that deep-clones every event pays that cost on every unit for every consumer.
- Seed the observer's state **before** resuming persisted work, or the resume stream races an unseeded tally (double-spawn / missed drain).

### 6. One always-installed shutdown handler beats two coordinated ones

Two `process.once(SIGTERM)` handlers with overlapping teardown (one for widgets in `start()`, one for sessions in `main.ts`) don't compose: both fire, and the one whose promise resolves first calls `process.exit(0)`, killing the other's in-flight work. The first "fix" — *skip* the second handler when the first is expected — created a worse hole: when the first handler is registered **conditionally** (only if a space resolved) and that condition fails (Tinstar unreachable), the skip guard leaves **zero** handlers, and nothing is disposed in exactly the hung-Tinstar case teardown exists for.

- Consolidate to **one shutdown method** that does all teardown, and **one always-installed** signal handler that races it against a grace timer. Don't split teardown across two handlers and don't gate the handler's *existence* on a best-effort condition.
- The invariant is "**at least one handler that disposes X is always installed**," never "handler B installs iff condition C held."

## Why This Matters

Every trap here shares a shape: the **happy path passes and tests green**, and the failure only appears under a second-order interaction — a slow CLI boot, a retry-after-drain, a rescan, a tailnet `PUBLIC_URL`, a throw in machinery, a failed space resolution on shutdown. Background-agent *machinery* is exactly where these hide, because the agent is invisible (no canvas card, no inbox row) — a leaked session, a dropped retro, or a clobbered runtime produces no visible error, just silently missing supervision. Five of the six were caught by an adversarial review pass **after** green tests, which is the real lesson: for invisible machinery, budget an adversarial "construct the failing interleaving" pass, not just happy-path coverage.

## When to Apply

- Building any daemon that spawns and manages background agent/CLI sessions as machinery (not user-facing collaborators).
- Pushing commands to a running tmux/CLI session rather than only at creation.
- Deriving a reclaim-across-restart identity from mutable domain state.
- Letting an agent author artifacts the daemon stores as files and later executes.
- Adding routes/observers to a trust-gated control plane with an existing redaction or critical-path contract.

## Examples

**Boot-window loss (trap 1) — deliver boot-critical text in the create body, not a follow-up prompt:**

```
// WRONG: run drained before spawn resolved → flush the retro via a post-spawn prompt
onSpawnResolve(() => enterPrompt(session, retroText))   // 200, typed into a booting CLI, gone

// RIGHT: fold it into the create-body brief (rides the CLI launch argv)
spawnSession({ name, prompt: brief + (drainedDuringSpawn ? "\n\n" + retroText : "") })
```

**Retry-after-drain collision (trap 2) — disarm the previous epoch's reaper on name reuse:**

```
const prev = state.run
if (prev && prev.session === session) {   // retry recomputed the drained run's name
  prev.cancelReaper?.(); prev.reaped = true   // else prev's reaper later kills the NEW session
}
```

**Sidecar clobber (trap 3):** `<chart>.proposal.json` (registry globs `*.ya?ml` → invisible), never `<chart>.proposed.yaml` (loaded as a chart named `<chart>.proposed`, clobbering the runtime).

**Loopback read (trap 4):** `GET /proposal` (returns raw chart YAML) → `writeGate(addr)` loopback-only, same as `POST /proposal`; the tailnet gets only the redacted `/def`.

## Related

- [safe-triggers-in-a-hot-reloadable-daemon](safe-triggers-in-a-hot-reloadable-daemon.md) — the timer/config/liveness rules this pattern assumes; the supervisor's timers follow them.
- [subprocess-timeout-not-bounded-by-stream-drain](../performance-issues/subprocess-timeout-not-bounded-by-stream-drain.md) — the sibling "await the wrong signal and hang" trap for subprocesses; trap 1 is its send-keys analogue (await/trust the wrong success signal).
- [root-relative-urls-escape-the-tinstar-widget-proxy](../ui-bugs/root-relative-urls-escape-the-tinstar-widget-proxy.md) — the UI panels for this feature follow its relative-URL rule.
