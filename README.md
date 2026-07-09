<div align="center">

<img src="docs/assets/whoachart-logo.png" alt="whoachart" width="420">

**A flowchart that makes you go _whoa_.**

Watch work flow through your pipelines as live marbles rolling across a node graph — agent runs, build/test pipelines, review gates, morning triage, whatever you can describe in a little YAML.

</div>

---

## What is whoachart?

whoachart is a tiny daemon that turns a YAML **chart** into a live, visual pipeline. You define **nodes** (sources, shell steps, decisions, ends) connected by **edges**; you drop a **marble** in at the start; and whoachart animates that marble rolling through the graph as each node runs and routes it onward. It's part flowchart, part marble-diagram, part live dashboard.

- **Charts are just YAML.** A chart is a list of nodes and how they connect. Drop one in a directory and the daemon serves it.
- **Marbles are units of work.** Submit a marble with some context; it flows node-to-node. Decision nodes route it down named edges.
- **Nodes do real things.** `shell` nodes run commands; `decision` nodes branch; `source`/`end` nodes mark entry and exit.
- **Everything is live.** The browser UI streams marble positions, node logs, and outcomes as they happen.
- **It's better with [Tinstar](#better-with-tinstar).** whoachart renders each chart as a browser widget right on your multi-agent canvas.

Built to run on [Bun](https://bun.sh).

---

## Quick start

```bash
git clone https://github.com/except-pass/whoachart.git
cd whoachart
bun install

# Start the daemon (serves every chart in ./examples by default)
bun start
```

The daemon comes up on **`:5330`** and prints a UI link per chart:

```
[whoachart] daemon up on :5330 — charts: build-pipeline, agent-review, ...
[whoachart]   ui: http://localhost:5330/ui/charts/build-pipeline
```

Open that URL, then push a marble through it from another terminal:

```bash
bun run src/cli.ts submit build-pipeline --context '{"tests_pass":"yes"}'
```

Watch it roll through `ingest → build → test → shipped` in the browser.

---

## 🤖 Install with your agent (copy / paste)

Paste the block below into Claude Code (or any capable coding agent). It clones, installs, checks for Tinstar, and brings the daemon up — no further input needed.

```text
Set up the whoachart repo for me end to end:

1. Clone it and enter the directory:
   git clone https://github.com/except-pass/whoachart.git
   cd whoachart

2. Make sure Bun is installed (https://bun.sh). If `bun --version` fails,
   install it with:  curl -fsSL https://bun.sh/install | bash
   then re-open the shell so `bun` is on PATH.

3. Install dependencies:
   bun install

4. Run the tests to confirm a clean checkout:
   bun test

5. Check whether Tinstar is running (whoachart renders its charts as widgets on
   the Tinstar canvas when it's up):
   curl -sf http://localhost:5273/api/state > /dev/null \
     && echo "tinstar up — whoachart will post chart widgets to the canvas" \
     || echo "tinstar down — whoachart still works standalone in the browser"

6. Start the daemon in the background and capture its log:
   WHOACHART_CHARTS=examples bun start

7. Read back the "ui:" lines it prints and give me the chart URLs. Then submit a
   demo marble so I can see it move:
   bun run src/cli.ts submit build-pipeline --context '{"tests_pass":"yes"}'

Report the UI URLs and whether Tinstar was detected.
```

---

## Concepts

A chart is YAML. Here's the shape (see [`examples/`](examples) for full, runnable ones):

```yaml
name: build-pipeline
nodes:
  - id: ingest
    type: source            # entry point
    name: New build
  - id: build
    type: shell             # runs a command; can merge data into the marble's context
    name: Build
    description: >          # human-readable docs for what this step does
      Compiles the project and uploads build artifacts.
    doc: https://runbooks.example.com/build   # optional link to a runbook/skill
    config:
      on_enter: |
        echo "building..."
        echo '{"merge":{"built":true}}'
  - id: test
    type: decision          # emits {"next":"<edge>"} to route the marble
    name: Tests pass?
    config:
      on_enter: |
        ctx=$(cat "$WHOACHART_CONTEXT")
        echo "$ctx" | grep -q '"tests_pass":"yes"' \
          && echo '{"next":"pass"}' || echo '{"next":"fail"}'
  - id: shipped
    type: end               # terminal node
    name: Shipped
    config: { outcome: success }
```

- **source** — where marbles enter.
- **shell** — runs `config.on_enter`; emit `{"merge": {...}}` on stdout to enrich the marble's context.
- **decision** — emit `{"next": "<edge-name>"}` to choose the outgoing edge.
- **end** — terminal; records an `outcome`.

Any node can also carry **docs**, separate from the code it runs:

- **`description`** — a markdown string explaining what the step does. Surfaced in the node drawer (a "what this does" section above the code), in the canvas hover card, and in the `/def` API so an agent routing through the chart can understand each step without reading shell.
- **`doc`** — an optional link to an external runbook or skill (`http(s)` URLs become clickable in the drawer).

Routing is **node-centric**: a node decides which edge the marble takes next, so the same chart reads cleanly whether it has one path or ten.

---

## CLI

The CLI talks to a running daemon over HTTP (default port `5330`, override with `--port`).

| Command | What it does |
| --- | --- |
| `whoachart charts` | List loaded charts |
| `whoachart reload` | Rescan the store dir for new chart files (additive; usually unnecessary — see [Adding a chart](#adding-a-chart)) |
| `whoachart submit <chart> [--context json] [--workpiece path] [--start node]` | Drop a new marble into a chart |
| `whoachart marbles <chart>` | List marbles and their positions |
| `whoachart signal <chart> <marble> --next <edge> [--merge json]` | Manually advance a waiting marble |

Run via `bun run src/cli.ts <command>` (or `bun link` it as `whoachart`).

---

## Configuration

All optional — sensible defaults shown.

| Env var | Default | Purpose |
| --- | --- | --- |
| `WHOACHART_CHARTS` | `examples` | Comma-separated dirs and/or `.yaml` files to load |
| `WHOACHART_CHARTS_DIR` | (inferred) | The single writable chart-store dir for CRUD/hot-reload |
| `WHOACHART_COLLECTIONS_DIR` | (none) | Dir of `collection.yaml` manifests — each groups related charts into one named, viewable **collection** (`/ui/collections/<name>`). Unset → collections disabled |
| `WHOACHART_STORE` | `./.whoachart` | Where marble/run state is persisted |
| `WHOACHART_PORT` | `5330` | Port the daemon binds |
| `WHOACHART_PUBLIC_URL` | `http://localhost:<port>` | URL browsers use to reach the daemon (set this on a tailnet/remote box — Bun binds `0.0.0.0`, so no port-forwarding needed) |
| `TINSTAR_URL` | `http://localhost:5273` | Tinstar dashboard to post chart widgets to |
| `WHOACHART_WIDGETS` | (off) | `1` auto-places one Tinstar browser-widget per chart on the canvas at start. Off by default — serving a chart no longer pushes it onto the canvas (use the Tinstar plugin's chart-picker on demand instead). Pair with `WHOACHART_SPACE` so the widgets tear down on shutdown |
| `WHOACHART_SPACE` | (none) | Confine all browser widgets to one Tinstar space and tear them down on shutdown — keeps dev/test noise off your main canvas |
| `WHOACHART_AGENT_SPACE` | (none) | Tinstar space supervisor sessions are spawned into (distinct from `WHOACHART_SPACE`, which is widgets only) |
| `WHOACHART_WATCH` | `1` (on) | Auto-picks-up chart files dropped into the store dir (no restart). Set `0` to disable. Needs a store dir — see `WHOACHART_CHARTS_DIR` |

### Adding a chart

Drop a `.yaml` into the chart-store dir. The daemon notices and brings it live —
no restart, no reload:

```bash
mv my-chart.yaml charts/            # goes live within ~500ms
whoachart charts                    # it's there
```

Pickup is **additive only**. A file whose chart name is already live is never
re-read, so editing a running chart in place is a no-op — the daemon keeps
serving the old definition. Edits and deletes are explicit, because both can
strand marbles that are mid-flight:

| You want to | Do this |
| --- | --- |
| Add a chart | Move the file in — automatic |
| Change a live chart | `PUT /api/charts/<name>` (refuses with `409` if a marble sits on a node the edit removes) |
| Remove a live chart | `DELETE /api/charts/<name>` |
| Force a rescan now | `whoachart reload` — a ~20ms additive rescan; it does **not** restart the daemon |

A skipped edit is **reported, not swallowed**. When a rescan sees that a live
chart's file changed on disk, it leaves the running definition alone (as above)
and names the file in `skipped`, alongside a one-line log notice:

```bash
curl -X POST localhost:5330/api/charts/reload
# {"loaded":[],"skipped":["my-chart"],"errors":[]}
#                ^ your edit was seen and NOT applied — PUT it to go live
```

Without this, an ignored edit and a rescan with genuinely nothing to do both
returned `{"loaded":[]}` and `200`, which reads as success. The log notice fires
once per distinct edit, not once per filesystem event, so editing in a loop does
not spam the journal.

> **Draft new charts outside the store dir, then move them in.** A `mv` is one
> atomic rename, so the daemon only ever sees a complete file. Writing a new
> chart directly in the store dir means each save is a pickup attempt: an
> incomplete-but-valid draft can go live early, and — since pickup is
> additive-only — your later saves are then ignored until you `PUT` or restart.
> Bad YAML is harmless (it's logged per-file and skipped, never fatal).

Set `WHOACHART_WATCH=0` to turn auto-pickup off and drive it by hand with
`whoachart reload`. Auto-pickup needs a single writable store dir; if
`WHOACHART_CHARTS` names several dirs or an explicit file, the daemon says so at
startup and stays in manual mode.

---

## Managing the daemon

The daemon runs detached (it survives the session that launched it) with no
external supervisor. Manage its lifecycle with the `whoachart daemon` command
rather than hand-running `bun start` — going through the CLI is what honors the
pidfile lock that stops two launches from racing for the port.

```bash
cp .whoachart.env.example .whoachart.env   # first time — edit for your box
whoachart daemon start      # locked, detached launch; logs to .whoachart/daemon.log
whoachart daemon status     # running? pid, port, uptime, HEAD vs origin/main, chart count
whoachart daemon restart    # stop → wait for the port to free → start
whoachart daemon stop       # SIGTERM (3s grace) → SIGKILL fallback → free the port
```

`start` reads launch env from `.whoachart.env` (gitignored; see
`.whoachart.env.example` for every variable). It refuses to launch if that file
is missing, if the daemon is already running, or if the port is held by a daemon
it didn't start. The pid is tracked in `.whoachart/daemon.pid`.

**If the daemon is supervised by systemd** (a `whoachart-daemon.service` unit),
`start`/`stop`/`restart` refuse and point you at `sudo systemctl restart
whoachart-daemon` — managing it with both would have the CLI daemon and the
`Restart=always` unit fight over the port. Use `whoachart daemon status` to
inspect it, and `--force` only if you've disabled the unit.

---

## Triggers, registration & supervisors

Charts can be stored anywhere and registered with a running daemon, and can fire
themselves on a schedule, on a webhook, or be overseen by an agent.

**Register a chart from anywhere** — symlinked into the store dir, survives a restart:

```bash
curl -X POST http://localhost:5330/api/charts \
  -H 'Content-Type: application/json' -d '{"path":"/abs/path/to/chart.yaml"}'
```

Registration is loopback-only. A raw-YAML body still registers by value (copied into the store).

**Triggers** are a top-level block. Each entry binds a source node to a schedule
or webhook; cron/interval context and webhook bodies are validated against the
source's form:

```yaml
triggers:
  - { cron: "0 9 * * 1-5", start: scan }   # 5-field cron, local time
  - { every: 15m, start: scan }            # interval: <n>s|m|h
  - { webhook: poke, start: scan }         # POST /api/hooks/<chart>/poke
```

Schedules run in-process and fire **forward-only** — ticks missed while the daemon
was down are not replayed. Webhooks are **tailnet-internal** (loopback + Tailscale
peers), so no extra auth; bridging public services (GitHub/Jira cloud) needs a
separate relay.

### Supervised runs

The `supervisor:` block turns a chart into an **AI-supervised automation**: a
trigger kicks off a run, a hidden agent session oversees it end-to-end, exceptions
surface to a human, and the agent proposes improvements to the chart itself.

For each **run** (the chart going from idle to having live marbles, until they
drain), the daemon spawns one background Tinstar session. It gets **doorbell**
prompts on decision/exception events plus a periodic **heartbeat** nudge; it may
resolve only gates marked `decider: agent` (never `decider: human`); routine
exceptions land as marble annotations, and for urgent ones the agent flips its
own session visible so it appears in your Tinstar inbox. When the run drains the
agent writes a **run report** (the reports panel in the chart UI) and, per
`improve`, files a chart-improvement **proposal** — surfaced as a banner with
Apply/Dismiss — then exits. Set `WHOACHART_AGENT_SPACE` to confine these
sessions to a Tinstar space; `TINSTAR_URL` tells the daemon where Tinstar lives.

```yaml
supervisor:
  brief: "Resolve routing gates; leave approvals to a human."
  events: [blocked, failed]   # doorbell filter (default); enter/traverse etc. cost one agent turn EACH
  heartbeat: 10m              # periodic nudge while the run is live; "off" disables
  improve: propose            # propose (default) | auto | off
nodes:
  - { id: route, type: human, decider: agent, config: {} }
```

Cautions. **`heartbeat: off`** removes the backstop that re-surfaces a
dropped doorbell — a wedged gate can then sit unnoticed (lint warns about this
combination). **`improve: auto`** lets the agent apply its own proposal with no
human review; don't enable it on charts that ingest untrusted external content
(webhook payloads, third-party API responses) — the improving agent reads that
content, and chart YAML is executable shell. Applies are refused while any
marble is live and when the chart changed since the proposal was written; the
prior YAML is always backed up first. **Applying or dismissing a proposal is
loopback-only** (it installs code, so it rides the same trust gate as chart
writes) — do it from the daemon's host, not a tailnet browser. Set
**`supervisor.project`** to the chart's repo so the agent can read the current
chart to author a faithful improvement (the API never serves raw chart YAML;
lint warns when `improve` is on without a project).

---

## Hooks

Hooks are whoachart's take on [Claude Code's hooks](https://docs.anthropic.com/en/docs/claude-code/hooks):
a top-level block that runs **arbitrary shell commands** when a marble crosses a
lifecycle event. They are **observational** — a hook's exit code never changes
where a marble goes; it just fires, logs, and gets out of the way.

```yaml
hooks:
  - on: start                 # a marble entered the chart
    run: 'echo "started $WHOACHART_MARBLE" >> /tmp/runs.log'
  - on: enter
    node: review              # only when entering the `review` node (omit = any node)
    run: './notify-reviewer.sh'
  - on: traverse
    edge: rejected            # only when an edge named `rejected` is taken
    run: './page-oncall.sh'
  - on: end
    run: './record.sh'        # WHOACHART_OUTCOME is success|fail|warning
    timeout: 5000             # ms; the hook is killed if it overruns (default 30s)
```

**Events** — `start` (marble enters the chart), `enter` / `leave` (a node), `traverse`
(an edge), `blocked` (a marble waits at a gate), `failed` (a step errors or
mis-routes), `end` (a marble finishes).

**Matchers** — `node:` scopes a node event (and `start`) to one node id; `edge:`
scopes `traverse` to one edge name. Omit a matcher to fire for all. A matcher that
names nothing in the chart is surfaced as a lint warning, not an error.

**Payload** — every hook command receives the marble context two ways:

| | |
|---|---|
| **Env vars** | `WHOACHART_EVENT`, `WHOACHART_CHART`, `WHOACHART_MARBLE`, `WHOACHART_NODE`, `WHOACHART_CONTEXT` (path to a JSON file of the context), `WHOACHART_WORKSPACE`; plus `WHOACHART_EDGE`/`WHOACHART_FROM`/`WHOACHART_TO` on `traverse` and `WHOACHART_OUTCOME` on `end`. |
| **JSON on stdin** | `{ event, chart, marble: { id, status, context, workpiece }, node: { id, type, name }, edge?, outcome? }` — pipe it to `jq`. |

Hooks fire **fire-and-forget** (a slow hook never delays the marble) and are bounded
by `timeout`. Their stdout/stderr streams into the node inspector. They are
**per-chart only**, and run on the same loopback + Tailscale trust surface as the
rest of whoachart, so their commands are never exposed through `/def`.

> The per-node `on_leave` and per-edge `on_traversal` fields are inline shortcuts
> that predate this block and still work; `hooks:` is the general, matcher-based
> superset.

---

## <a id="better-with-tinstar"></a>✨ Better with Tinstar

whoachart runs fine on its own in the browser — but it really shines next to **Tinstar**, the multi-agent dashboard.

When Tinstar is up (default `http://localhost:5273`), whoachart posts each chart as a **live browser widget directly onto the Tinstar canvas**. That means:

- **Your pipelines live where your agents live.** A chart sits on the same canvas as the agent sessions feeding it — no extra tab to babysit.
- **Spatial context.** Widgets snap into a session's constellation, so a chart visually belongs to the work that produced it.
- **Scoped, tidy dev/test.** Set `WHOACHART_SPACE` and whoachart confines its widgets to one space and cleans them up on shutdown.
- **Agent-driven, end to end.** Agents on the Tinstar canvas can submit marbles and watch their own work flow through the chart in real time.

If Tinstar isn't running, whoachart simply serves the same charts at `http://localhost:5330/ui/charts/<name>` — nothing breaks, you just don't get the canvas integration.

> Tinstar's control plane (spawning agents, editor widgets, breakout rooms, posting artifacts) is documented in its own skills; point `TINSTAR_URL` at your instance to wire whoachart in.

There's also a thin **Tinstar plugin** ([`tinstar-plugin/`](tinstar-plugin)) that adds a chart-picker accessory to the canvas so you can open any whoachart chart without leaving Tinstar.

---

## Examples

Runnable charts in [`examples/`](examples):

| Chart | What it shows |
| --- | --- |
| `marble-demo.yaml` | The basics — a marble rolling through a few nodes |
| `build-pipeline.yaml` | Build → test → ship, with a decision gate |
| `gate-demo.yaml` | Human/approval gate routing |
| `agent-review.yaml` | An agent-review pipeline lane |
| `jira-morning.yaml` | Morning Jira triage → draft → approve → post |
| `plus-one-burndown.yaml` | A burndown-style flow |
| `automation-demo.yaml` | Cron + interval + webhook triggers, a supervisor, and an agent-decided gate |
| `hooks-demo.yaml` | Lifecycle hooks: `start`, a node-scoped `enter`, an edge-scoped `traverse`, and `end` |

---

## Development

```bash
bun test           # run the test suite
bun start          # run the daemon
```

Teardown helper for cleaning up Tinstar widgets created by a run:

```bash
bin/whoachart-teardown
```

---

## License

See repository for license details.
