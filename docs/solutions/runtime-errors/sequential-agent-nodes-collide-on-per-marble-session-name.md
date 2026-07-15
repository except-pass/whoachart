---
title: "Sequential agent nodes on one marble collide on a per-marble session name"
date: 2026-07-15
category: runtime-errors
module: nodeTypes/agent
problem_type: runtime_error
component: background_job
symptoms:
  - "The second `agent` node on a marble dies with SpawnSessionError: spawnSession failed: 409 CONFLICT — Session 'wc-<chart>-<marbleId>' already exists"
  - "A marble that cleared the first agent node lands in status `failed` instead of blocking at the next agent node"
  - "Deterministic on any chart with two or more sequential agent nodes under keep_session: true (real repro: factory-improve.yaml, land-ticket -> evaluate -> land-improvements)"
  - "Intermittent even without keep_session: a teardown race when the next node spawns before the fire-and-forget stopSession completes"
root_cause: scope_issue
resolution_type: code_fix
severity: high
related_components:
  - service_object
tags:
  - tinstar
  - session-naming
  - agent-node
  - 409-conflict
  - keep-session
  - multi-agent
  - marble
---

# Sequential agent nodes on one marble collide on a per-marble session name

## Problem

A whoachart chart can place several `agent` nodes back-to-back on one marble's
path (the real repro is `factory-improve.yaml`: `land-ticket -> evaluate ->
land-improvements`). A marble is one unit of work that traverses the whole
node-graph; each `agent` node it lands on calls `launcher.spawnSession(...)` to
open a Tinstar session for that step. The session name was derived **per
marble** — from `(chart, marble)` only — so every agent node on a marble asked
Tinstar for the *same* name. Because a Tinstar session name is a **unique key
while the session is live**, the second agent node's spawn 409'd against the
first node's still-live session, and the marble went `failed` instead of
blocking at the second node.

## Symptoms

- `SpawnSessionError: spawnSession failed: 409 CONFLICT "Session 'wc-<chart>-<marbleId>' already exists"` raised from the second agent node's `run()`.
- A marble that cleared the first agent node ends up `failed` at the second, rather than `blocked` awaiting its human/agent signal.
- **Deterministic** when the earlier node sets `keep_session: true` — the daemon deliberately skips teardown for kept sessions (`signal()` in `src/daemon.ts` gates teardown on `keep_session !== true`), so the first session is guaranteed still live when the second spawns.
- **A flaky race** under the default `keep_session: false` — daemon teardown is fire-and-forget (`void this.launcher.stopSession(...).catch(...)`, never awaited) and `engine.signal` enqueues the next step asynchronously, so whether the first session is torn down before the second spawns is a timing coin-flip.

## What Didn't Work

- **Awaiting teardown before the marble resumes** (i.e. `await stopSession(...)` in `Daemon.signal` before re-queueing the marble). Rejected: it couples the marble's resume to a possibly-slow or failing Tinstar `stopSession`, breaking the intentional fire-and-forget resilience invariant — teardown must never be able to wedge a resume (the same invariant the codebase holds for hooks and triggers). It also does nothing for the `keep_session: true` case, which never tears down at all.

## Solution

Scope the name to `(chart, marble, NODE id)`. One logical line in
`src/nodeTypes/agent.ts`:

**Before**

```ts
const name = `wc-${ctx.marble.chart}-${ctx.marble.id}`.toLowerCase().replace(/[^a-z0-9-]/g, "-")
```

**After**

```ts
const name = `wc-${ctx.marble.chart}-${ctx.marble.id}-${ctx.node.id}`
  .toLowerCase()
  .replace(/[^a-z0-9-]/g, "-")
```

Distinct nodes now get distinct names, so their sessions never clash. Teardown
and focus read the **stored** `_session` value from `marble.context` (persisted
at spawn time via `merge: { _session }`), not this derivation, so they remain
correct with no other change. The fix deliberately does **not** await teardown,
preserving the fire-and-forget invariant.

Fix commit `fcfc8cc`; test/doc hardening `70f2f81`.

## Why This Works

A session name must be unique only among sessions that can be **concurrently
live**. Sequential agent nodes on one marble are precisely a set of
concurrently-live sessions (guaranteed so under `keep_session`). Adding the node
id makes the name unique across that set, and both failing paths close:

- `keep_session: true`: the first and second sessions are both alive, but now under different names — no collision.
- `keep_session: false` (default): even if the first session's fire-and-forget teardown hasn't completed when the second spawns, the second's name doesn't overlap the first's, so the race is benign.

## Prevention

**The generalizable rule:** a deterministic name for a keyed external resource
(a Tinstar session, or anything whose name/id is a unique key) must include
**every dimension along which the same unit of work can spawn more than one
concurrent instance** — not just the work item, but the step. Here the unit of
work is the marble, but the marble runs *many steps*, so the node is a required
dimension of the name. Naming by the work item alone is a latent collision the
moment that work item fans out across steps that can be live at once.

Two known residual limits, documented in-code as unsupported shapes:

- **Self-loops:** a marble that loops back into the *same* agent node re-derives the same name and can still self-collide (deterministic 409 under `keep_session: true`, a race otherwise). No current chart does this; true reuse across re-entry would need launcher-level resume semantics.
- **Sanitization aliasing:** node ids that `.toLowerCase().replace(/[^a-z0-9-]/g,"-")` maps to the same segment (`Eval`/`eval`, `eval.a`/`eval-a`) still collide — a pre-existing class that already applied to the chart segment.

**Regression-test pattern (the `ConflictLauncher` fake).** Drive a real `Daemon`
with a `SessionLauncher` fake that models the *one* Tinstar behavior the bug
hinges on: a name is a unique key while live, so a duplicate create 409s, and
`stop`/`delete` free it. The shared `FakeLauncher` was insufficient — it only
409s on a hand-seeded `occupied` set and does not reject a *still-live*
duplicate, which is the exact collision under test.

```ts
class ConflictLauncher implements SessionLauncher {
  spawned: SpawnSessionOpts[] = []
  stopped: string[] = []
  deleted: string[] = []
  private live = new Set<string>()
  async spawnSession(o: SpawnSessionOpts) {
    if (this.live.has(o.name)) {
      // Mirror TinstarClient.spawnSession's non-OK -> SpawnSessionError(409).
      throw new SpawnSessionError(`spawnSession failed: 409 {"error":"Session '${o.name}' already exists"}`, 409)
    }
    this.live.add(o.name)
    this.spawned.push(o)
    return { name: o.name }
  }
  async stopSession(n: string) { this.live.delete(n); this.stopped.push(n) }
  async deleteSession(n: string) { this.live.delete(n); this.deleted.push(n) }
  async enterPrompt() { return true }
}
```

The suite (`tests/daemonMultiAgentNode.test.ts`) covers both paths with **three**
sequential agent nodes on one marble (matching the real repro):

1. `keep_session: true` — asserts each node settles `blocked` (not `failed`), three distinct session names each carrying the marble id and its node id, and that earlier sessions are **never** in `stopped` (proving per-node *naming*, not teardown, is what averts the collision).
2. default `keep_session: false` — asserts the same non-collision while earlier sessions *are* torn down, proving per-node naming holds even when the fire-and-forget teardown timing varies.

## Related Issues

- `docs/solutions/architecture-patterns/ai-supervised-background-session-gotchas.md` — **"Trap 2: A deterministic session id derived from a domain property collides across retry"** is the same failure *family* (a deterministic external-session name is a unique key → 409) on a **different axis**. Trap 2 is *temporal* — the same unit of work re-run across retry epochs recomputes a drained run's name — in the separate `wc-run-<chart>-<runId>` supervisor namespace; its lesson is that the *reaper-disarm* is the real fix, **not** more id precision. This learning is *spatial/graph* — the same unit of work spawning parallel-live sessions across distinct steps in the `wc-<chart>-<marbleId>` agent-node namespace; here dimensioning the id (adding the node) **is** the correct fix. The two are complementary: don't add id precision when it's the *same* unit re-run (disarm the reaper); *do* add an id dimension when the axis is a *distinct* step. The unifying rule — a deterministic session name must span every concurrent-liveness dimension, temporal *and* spatial — is worth stating in both once a third instance appears.
- `docs/solutions/architecture-patterns/safe-triggers-in-a-hot-reloadable-daemon.md` — shares the fire-and-forget-async-spawn teardown seam in `src/daemon.ts` that this fix leaves (correctly) untouched.
