# Concepts

> Shared domain vocabulary for this project — entities, named processes, and status concepts with project-specific meaning. Seeded with core domain vocabulary, then accretes as ce-compound and ce-compound-refresh process learnings; direct edits are fine. Glossary only, not a spec or catch-all.

## Relationships

A Chart owns its Nodes and Edges. A Marble flows through one Chart, entering at a source Node and traversing one Edge at a time until it reaches an end. Live Marbles constitute a Run. Hooks, Triggers, and a Supervisor are chart-level concerns: Triggers create Marbles, Hooks observe a Marble's lifecycle, and a Supervisor oversees one Run of the Chart, filing a Run report when it drains.

## Chart structure

### Collection
A named, thematically-linked set of Charts the operator views together, declared in a thin manifest (`name`, `title`, `description`, and an ordered list of member Chart names). A Collection *references* its members by name — it never owns or loads them, so a member naming an unloaded Chart shows as a missing card rather than an error. It renders as an index of member cards with live status, expandable to a combined canvas of every member's node-graph. Membership is orthogonal to a Chart's runtime space.

### Chart
A whoachart pipeline declared as YAML — a set of Nodes connected by Edges, plus optional chart-level Triggers, Hooks, and a Supervisor. Each Chart renders as a live, visual node-graph that animates Marbles moving through it. A Chart may belong to a Collection.

### Node
A single step in a Chart. A Node does real work when a Marble enters it — running a command, branching on a decision, or marking the Chart's entry or exit. Nodes connect to other Nodes through Edges. Every Node has a type that determines what it does when a Marble enters — see Node types.

### Edge
A directed, optionally-named connection from one Node to another. When a Marble leaves a Node it traverses exactly one outgoing Edge; a decision Node picks the Edge by name, routing the Marble down one branch.

## Node types

Every Node declares one of seven types, which decides what it does when a Marble enters. Two of them — Human and Agent — pause the Marble as a gate; the other five run and route it onward in a single step.

### Source
The entry Node where Marbles begin — a Chart's starting point. Inside the flow it does no work of its own and passes the Marble straight to its successor. A Source also declares whether Marbles may be admitted to it through the control API or only by manual submission.

### Shell
A Node that runs a shell command when a Marble enters, then routes the Marble by that command's result — the outgoing Edge it names and any context it merges back. A command that fails sends the Marble down the failure path. The general-purpose worker among Node types.

### Decision
A routing-only Node: it runs a script whose sole job is to name the outgoing Edge, branching the Marble without intending any side effect. Rendered as a diamond in the node-graph.

### API
A Node that makes an outbound HTTP request when a Marble enters and routes the Marble by whether the call succeeded or errored. A declarative alternative to a Shell Node for the common case of calling a service.

### Human
A gate Node: the Marble blocks here until a person (or a forcing caller) signals which outgoing Edge to take. What the operator sees and the choices offered come from the Node's presentation and its outgoing Edges.

### End
A terminal Node: it ends the Marble with an outcome — success, failure, or warning — and has no outgoing Edge. Reaching an End is how a Marble leaves the Chart.

### Agent
A gate Node that hands a Marble's current step to a live agent session: it spawns the session with a brief describing that one step, then blocks the Marble until the agent signals which outgoing Edge to take.

An Agent Node's session belongs to the *step*, not the Marble — one Marble crossing several Agent Nodes gets a distinct session at each. By default the session is torn down once the Marble advances past the gate; a Node may instead keep it alive beyond that.

## Work in flight

### Marble
A unit of work that flows through a Chart. A Marble is submitted with a context payload, enters at a source Node, and rolls Node-to-Node along Edges as each step runs and routes it onward.

A Marble carries context that steps merge into as it advances, and moves through the Marble status lifecycle below. It fires the Chart's Hooks as it crosses lifecycle events but is never redirected by them.

### Marble status
The lifecycle state of a Marble: *queued* (awaiting its next step), *running* (a step is executing), *blocked* (paused at a gate, awaiting an external signal to resume), *done* (reached an end successfully), or *failed* (a step errored or could not route).

### Run
One live epoch of a Chart's activity: it begins when the Chart's count of live Marbles (queued, running, or blocked) rises from zero, and drains when that count returns to zero with at least one Marble exited (done or failed). A Run is emergent from Marble statuses — nothing declares it — and a Marble parked at a gate keeps the Run alive indefinitely.

## Chart-level automation

### Hook
A chart-level shell command that fires as a pure observer when a Marble crosses a lifecycle event — entering or leaving a Node, traversing an Edge, or the Chart starting, blocking, failing, or ending. A Hook receives the event and the Marble's context but its exit code never changes the Marble's path; it is observational, fire-and-forget, and bounded by a timeout.

### Trigger
A chart-level rule that creates a Marble automatically — on a schedule (cron or interval) or in response to an inbound webhook — rather than waiting for a manual submission. Triggers fire forward-only: ticks missed while the daemon was down are not replayed.

### Supervisor
An optional agent session that oversees one Run end-to-end: one hidden, ephemeral session per Run, spawned when the Run starts and gone shortly after it drains. The daemon pushes it doorbell prompts on decision and exception events plus a periodic heartbeat; it acts only on the gates it is permitted to decide, leaving the rest for a human — the permission marker is advisory (honored by the agent's brief), not enforced where the decision is applied. At drain it writes a Run report, may propose (or, when so authorized, apply) an improvement to the Chart, and ends its own session.

### Run report
A markdown narrative the Supervisor files when its Run drains: what ran, what it decided at gates, exceptions and how they were handled, and improvement observations. Stored per Run alongside the Chart and readable in the Chart's UI; kept on Chart delete unless purged, like Marble run-state.

## Flagged ambiguities

- "session" names two distinct things that must not be conflated: an **Agent** Node's session works a single Marble's step (one per Agent Node the Marble crosses), while a **Supervisor**'s session oversees a whole Run (one per Run). They have separate identities and lifecycles.
