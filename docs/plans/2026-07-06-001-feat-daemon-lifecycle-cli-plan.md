---
title: "feat: whoachart daemon lifecycle CLI (start/stop/restart/status)"
type: feat
date: 2026-07-06
depth: standard
status: ready
origin: brainstorm-in-session (2026-07-06 daemon-restart pain)
---

# feat: `whoachart daemon` lifecycle CLI (start/stop/restart/status)

## Summary

Add a `whoachart daemon <start|stop|restart|status>` command that manages the single canonical `:5330` daemon: a locked, detached launch that survives session exit, a graceful stop, an atomic restart, and a status readout. Today the CLI (`src/cli.ts`) is purely an HTTP client to an *already-running* daemon — it has no lifecycle commands, so restarting means hand-running `ps`/`kill`/`setsid` with a long env incantation that lives only in an operator's memory. That gap caused a real port-race during a live restart in this session (two launchers grabbed `:5330` in the relaunch gap). This command codifies the launch recipe into the repo and adds an `O_EXCL` pidfile lock so the common path can't race.

---

## Problem Frame

The whoachart daemon is one process on one port serving many charts from a charts directory (`resolveCharts`, `src/main.ts:8`). It runs **detached under init** — no supervisor, no auto-restart. Managing it today requires:

- Reconstructing a ~200-char `setsid env WHOACHART_… bun start` recipe from a memory note (fragile, not in the repo).
- Hand-hunting the PID, `SIGTERM`, and polling the port to stop it.
- No way to ask "is it up, on what commit, serving how many charts?"

And because nothing coordinates launches, two actors starting the daemon in the same window race for the port — exactly what happened mid-session (the loser logged `Failed to start server. Is port 5330 in use?`).

**Scope decision (from brainstorm):** manage a **single canonical daemon** (no named profiles / multi-instance), a **CLI subcommand** (not systemd — so no crash-supervision or boot-persistence), reading a **gitignored `.whoachart.env`** with a committed example.

---

## Requirements

- **R1** — `whoachart daemon start` launches the daemon detached (survives the CLI process and the calling session exiting), reading launch env from `.whoachart.env`, logging to a file, and recording the daemon PID in a pidfile.
- **R2** — `start` is race-safe: two concurrent starts, or a start while the daemon is already running, must not both launch. The second reports "already running (pid N)" and exits non-zero-free (clean message, no spawn).
- **R3** — A **stale** pidfile (recorded PID no longer alive) must not wedge `start`; it is reclaimed automatically.
- **R4** — `whoachart daemon stop` gracefully stops the running daemon (`SIGTERM`, honoring the daemon's existing 3s graceful shutdown), waits for the port to free, escalates to `SIGKILL` only if it won't die, and removes the pidfile.
- **R5** — `whoachart daemon restart` = stop-if-running → wait for port free → start, all serialized so it can't race itself.
- **R6** — `whoachart daemon status` reports running/stopped, PID, port, process uptime, the daemon checkout's `HEAD` vs `origin/main` ("running latest?"), and a responsiveness/chart-count probe against the running daemon.
- **R7** — Launch config is codified in the repo: commit `.whoachart.env.example` (generic values, every var documented); gitignore `.whoachart.env` (real, machine-specific).
- **R8** — Lifecycle logic lives in a new focused module, keeping `src/cli.ts` a thin dispatcher.

Traceability: R1–R6 → **U3**; R2/R3 lock mechanics → **U2**; env parsing (R1) → **U1**; R7 → **U4**; R8 → **U3** (module boundary).

---

## Key Technical Decisions

- **KTD1 — `O_EXCL` pidfile as the start-lock, port-bind as the hard backstop.** `start` acquires `.whoachart/daemon.pid` via an atomic exclusive create (`open` flag `wx`). Concurrent starts: one wins, the loser gets `EEXIST`. This makes the *common* path clean. The OS port-bind remains the ultimate guarantee — even a launcher that bypasses the CLI cannot double-bind `:5330`; it just fails with the daemon's existing "port in use" error (a safe failure, not corruption). We deliberately do **not** try to make the lock authoritative across non-CLI launchers; instead U4 retires the raw recipe so everyone uses the CLI. Rationale: cheap, dependency-free, and defense-in-depth with the kernel.
- **KTD2 — Detached spawn via Node `child_process.spawn(..., { detached: true, stdio: ['ignore', logFd, logFd] })` + `.unref()`.** `child.pid` is the actual daemon binder (confirmed: `bun run src/main.ts`, pid 738 in-session, held the `:5330` socket directly), so the pidfile tracks the right process. `detached: true` puts it in a new process group so it survives the CLI and the session. Directional — a `setsid`-wrapped `Bun.spawn` is an acceptable equivalent, but the Node-detached path gives a cleaner PID to record than `setsid` (whose immediate child is the short-lived `setsid` itself).
- **KTD3 — Spawn `bun run src/main.ts` directly, not `bun start`.** Avoids the extra `bun start → bun run` process layer (two PIDs) seen in-session; the directly-spawned process is the port binder. Script path resolves relative to the repo root (the module's own location), matching how `main.ts` already resolves `charts/`, `collections/`, and the store dir relative to `process.cwd()`.
- **KTD4 — pidfile + log under `.whoachart/`.** Already gitignored (`.gitignore` has `.whoachart/` and `*.log`), co-located with the marble store. `.whoachart/daemon.pid`, `.whoachart/daemon.log`. `start` ensures the dir exists first.
- **KTD5 — `stop`/`restart` wait on the *port*, not just PID exit, bounded ~5s.** The graceful handler in `src/main.ts` races `daemon.shutdown()` against a 3s grace; the port is the true "is it gone" signal. Poll the port (with a bounded deadline, unref'd timers per the repo's `context.ts` convention) and `SIGKILL` only after the grace lapses. Mirrors the SIGTERM→SIGKILL escalation in `src/context.ts:210`.
- **KTD6 — `.whoachart.env` is applied *over* the current environment, not replacing it.** So `PATH` etc. survive; the file only supplies the `WHOACHART_*` / `TINSTAR_URL` launch vars. Precedence: file wins over inherited for keys it sets.

---

## High-Level Technical Design

Module boundary and the start-lock flow (the race-critical path):

```
whoachart daemon <action>
        │  (src/cli.ts dispatch: cmd === "daemon", action = positional[1])
        ▼
src/daemonctl.ts
  ├─ parseEnvFile(path)        → Record<string,string>        [U1, pure]
  ├─ pidfile: acquireLock / readPid / isAlive / release       [U2, real FS]
  └─ start / stop / restart / status  → structured result     [U3]
```

`start` lock sequence (guards R2/R3):

```
start:
  ensure .whoachart/ exists
  if pidfile exists and pid alive        → report "already running (pid N)"; done
  try open(pidfile, "wx")                # atomic O_EXCL claim
     ├─ EEXIST → read pid
     │            ├─ alive → "already running"; done
     │            └─ dead  → stale: unlink, retry "wx" ONCE
     └─ ok → spawn detached child (bun run src/main.ts, env from .whoachart.env)
              write child.pid into pidfile
              print "started (pid N), logging to .whoachart/daemon.log"
```

`stop` / `restart`:

```
stop:  read pid → SIGTERM → poll port free (≤5s) → SIGKILL if still bound → unlink pidfile
restart: stop (if running) → await port free → start
```

---

## Implementation Units

### U1. Env-file parser

**Goal:** Parse `.whoachart.env` (KEY=VALUE lines) into a map the spawn step layers over `process.env`.
**Requirements:** R1, R6 (KTD6).
**Dependencies:** none.
**Files:** `src/daemonctl.ts` (new — `parseEnvFile`), `tests/daemonctl.test.ts` (new).
**Approach:** Read the file, split on newlines; ignore blank lines and lines whose first non-space char is `#`; split each remaining line on the first `=`; trim key and value; strip a single matching pair of surrounding quotes on the value. Return `{}` (not throw) when the file is absent — `start` then errors with a clear "no `.whoachart.env` found; copy `.whoachart.env.example`" message rather than a raw ENOENT. A malformed line (no `=`) is skipped with a collected warning, not a hard failure.
**Patterns to follow:** small pure exported functions as elsewhere in `src/` (e.g. helpers in `src/lint.ts`); `strict` TS, ESM.
**Test scenarios:**
- Happy path: `A=1\nB=two` → `{A:"1", B:"two"}`.
- Comments/blank lines: lines starting with `#` and empty lines are ignored.
- Whitespace: `  A = 1 ` → key `A`, value `1` (trimmed).
- Quoted value: `A="x y"` and `A='x y'` → `x y` (one surrounding pair stripped; inner quotes preserved).
- First-`=` split: `URL=http://h:5330?a=b` → value keeps the later `=`.
- Missing file → `{}` (no throw).
- Malformed line (`NOEQUALS`) → skipped, surfaced as a warning, other lines still parsed.

### U2. Pidfile lock + liveness helpers

**Goal:** The `O_EXCL` start-lock and PID liveness primitives that make `start` race-safe (KTD1).
**Requirements:** R2, R3.
**Dependencies:** none (co-lives in `src/daemonctl.ts`).
**Files:** `src/daemonctl.ts` (add `readPid`, `isAlive`, `acquireLock`, `releaseLock`), `tests/daemonctl.test.ts`.
**Approach:** `isAlive(pid)` = `process.kill(pid, 0)` returning true, catching `ESRCH`→false (and `EPERM`→true, process exists but not ours). `readPid(path)` parses the pidfile or returns undefined. `acquireLock(path, pid)` opens with flag `"wx"`; on `EEXIST`, read the recorded pid — if alive, return `{acquired:false, holder:pid}`; if dead, `unlink` and retry `"wx"` once, returning `{acquired:false, stale:true}` only if the retry also loses. `releaseLock` unlinks best-effort (ignore ENOENT). Use a temp dir per test via `mkdtemp` as the daemon tests do.
**Patterns to follow:** `tests/daemonReload.test.ts` / `tests/daemonSpace.test.ts` use `mkdtemp(join(tmpdir(), ...))`; best-effort unlink with swallowed errors mirrors `teardownWidgets` in `src/daemon.ts`.
**Test scenarios:**
- Fresh acquire: empty dir → `acquired:true`, pidfile contains the pid.
- Live holder: pidfile holds our own (alive) pid → second `acquireLock` returns `acquired:false, holder=that pid`, file untouched.
- Stale reclaim: pidfile holds a dead pid (e.g. a spawned-then-reaped process, or an implausible pid confirmed not alive) → `acquireLock` unlinks and succeeds.
- `isAlive`: own `process.pid` → true; a reaped child's pid → false.
- `readPid`: absent file → undefined; garbage contents → undefined (not throw).
- `releaseLock`: unlinks; calling again on the absent file does not throw.

### U3. `daemonctl` start/stop/restart/status + CLI dispatch

**Goal:** The four lifecycle operations and their wiring into `src/cli.ts`.
**Requirements:** R1, R4, R5, R6, R8.
**Dependencies:** U1, U2.
**Files:** `src/daemonctl.ts` (add `start`, `stop`, `restart`, `status`, `formatStatus`), `src/cli.ts` (dispatch `cmd === "daemon"`), `tests/cli.test.ts` (parseArgs cases), `tests/daemonctl.test.ts` (integration).
**Approach:**
- **start(opts):** ensure `.whoachart/`; if `isAlive(readPid())` → "already running"; parse `.whoachart.env` (error clearly if absent); `acquireLock`; open the log file for append and get its fd; `spawn("bun", ["run", <repoRoot>/src/main.ts], { cwd: repoRoot, detached: true, env: {...process.env, ...fileEnv}, stdio: ["ignore", logFd, logFd] })`; `child.unref()`; write `child.pid` to the pidfile; print started + log path. Belt-and-suspenders: if the port is already bound but no pidfile exists (externally launched), report that instead of spawning into a guaranteed bind failure.
- **stop():** read pid; if none/!alive → "not running", clean up any stale pidfile; else `process.kill(pid, "SIGTERM")`, poll the port until free or ~5s deadline (unref'd timers), `SIGKILL` if still bound after the grace, unlink pidfile, print stopped.
- **restart():** `stop()` then await port-free, then `start()`.
- **status():** assemble `{running, pid, port, uptime, head, upstream, ahead/behind, charts}`. Uptime from the process start (read `/proc/<pid>/stat` btime-delta, or fall back to pidfile mtime). `HEAD` vs `origin/main` via `git rev-parse HEAD` and `git rev-parse origin/main` in `repoRoot` (report "up to date" / "ahead N" / "behind N" / "diverged"; degrade gracefully if git or upstream is unavailable). Chart count + responsiveness via a short-timeout `fetch(${base}/api/charts)`. `formatStatus` renders a compact human block; the fetch/git/port checks are individually try-caught so one failure doesn't sink the whole readout.
- **cli.ts:** add an `else if (a.cmd === "daemon")` branch reading `positional[1]` as the action, dispatching to the four functions; unknown/absent action prints `usage: whoachart daemon <start|stop|restart|status>`. Extend the top-level usage string. Port override (`--port`) flows into `status`'s probe and the port-free polling.
**Port helper:** a small `isPortListening(port)` (attempt a loopback TCP connect, or reuse the daemon's own check shape) used by start's guard, stop's wait, and status.
**Patterns to follow:** `Bun.spawn` usage + SIGTERM→SIGKILL escalation in `src/context.ts:203-241`; unref'd bounded timers (`src/context.ts:18`); the existing `if (a.cmd === ...) { ... } else if ...` ladder and JSON-printing style in `src/cli.ts:62-113`.
**Execution note:** Start with a failing integration test that drives `start` → `status` → `stop` against an ephemeral port, then implement to green.
**Test scenarios:**
- parseArgs: `["daemon","start"]` → `{cmd:"daemon"}` with action `start` discoverable from positional[1]; likewise `stop`/`restart`/`status`; `["daemon"]` (no action) resolves to a usage/no-op path; `--port 5599` still parsed alongside `daemon status`.
- Integration (real, ephemeral port, minimal one-node chart dir, `TINSTAR_URL` pointed at a dead port so no live Tinstar is needed — the daemon tolerates Tinstar down): `start` → pidfile written + `status` reports running with that pid and chart count ≥1 → `stop` → port frees, pidfile removed, `status` reports stopped.
- start when already running: second `start` prints "already running (pid N)", does not spawn a second process, pidfile unchanged.
- start with stale pidfile (dead pid seeded) → reclaims and launches.
- start with missing `.whoachart.env` → clear error naming `.whoachart.env.example`, no spawn, no pidfile left behind.
- stop when not running → "not running", exits cleanly, clears a stale pidfile if present.
- restart from running → ends running with a *new* pid, port continuously reclaimed (old pid gone, new pid alive).
- status when stopped → running:false, no crash when git upstream or the HTTP probe is unavailable (each degrades to a placeholder).

### U4. Config example, gitignore, and docs

**Goal:** Codify the launch recipe in-repo and retire the memory-only incantation.
**Requirements:** R7.
**Dependencies:** none (docs can land alongside U3).
**Files:** `.whoachart.env.example` (new, committed), `.gitignore` (add `.whoachart.env`), `README.md` (new "Managing the daemon" subsection).
**Approach:** `.whoachart.env.example` lists every launch var with generic values and one-line comments: `WHOACHART_CHARTS=examples`, `WHOACHART_PORT=5330`, `WHOACHART_PUBLIC_URL=http://localhost:5330`, `TINSTAR_URL=http://localhost:5273`, and commented-optional `# WHOACHART_SPACE=`, `# WHOACHART_AGENT_SPACE=`, `# WHOACHART_COLLECTIONS_DIR=`, `# WHOACHART_STORE=`, `# WHOACHART_WATCH=1`. Add `.whoachart.env` to `.gitignore` (note: the existing `.env` rule matches only a file literally named `.env`, so `.whoachart.env` needs its own entry). README subsection documents `whoachart daemon start|stop|restart|status`, the `.whoachart.env` copy-from-example step, and that this is the one blessed way to launch (so the pidfile lock is honored). Out of scope for code, but noted: the `whoachart-daemon-ownership` memory + any raw-recipe references should point at `whoachart daemon start` (doc/memory follow-up, handled at commit time).
**Patterns to follow:** existing env-var table in `README.md` (the `WHOACHART_*` rows); `.gitignore` anchoring comments already present.
**Test scenarios:** Test expectation: none — config/docs only, no behavioral code. (The parser behavior against a real `.whoachart.env` is covered by U1/U3.)

---

## Scope Boundaries

**In scope:** the four lifecycle subcommands, the pidfile lock, the env-file config, docs.

### Deferred to Follow-Up Work
- Updating the `whoachart-daemon-ownership` memory and any operator runbooks to reference `whoachart daemon start` (done at commit time, not a code unit).

### Out of scope (explicit non-goals, from the brainstorm)
- **Named profiles / multi-instance** (`whoachart daemon start <name>`). We chose single-daemon.
- **systemd / any external supervisor** — so no auto-restart-on-crash and no start-on-boot. A crashed daemon stays down until someone runs `start`.
- Making the lock authoritative over launchers that bypass the CLI (the port-bind backstop covers safety; U4's docs steer everyone to the CLI).

---

## Risks & Dependencies

- **R-a — Detach semantics must actually survive session exit.** If `detached`/`unref` is wrong, the daemon dies when the CLI or tmux session exits. Mitigation: the integration test asserts the child outlives the spawning `bun test` process to the point `status` sees it, then `stop` reaps it; manual verify (LFG browser/verify step) confirms it survives the launching shell.
- **R-b — `child.pid` might not be the port binder** if `bun run` were to fork a grandchild. In-session evidence says it does not (pid 738 held the socket directly), but the integration test guards this by asserting the recorded pid is the one that frees the port on stop.
- **R-c — Port-free polling races a slow shutdown.** Bounded ≤5s with SIGKILL escalation prevents a hang; mirrors `context.ts`. A daemon that ignores SIGTERM is still force-killed.
- **Dependency:** Bun runtime (already required); Node `child_process`, `fs`, `net` (built-ins). No new packages.

---

## Verification

- `bunx tsc --noEmit` clean and `bun test` green (CI runs both).
- New `tests/daemonctl.test.ts` + `tests/cli.test.ts` additions pass, including the real start→status→stop integration on an ephemeral port.
- Manual: `whoachart daemon start` from the repo launches the `:5330` daemon detached; `status` shows running + PID + HEAD-vs-origin; `start` again reports "already running" (no second process, no port race); `stop` frees the port; the daemon survives closing the launching shell.
