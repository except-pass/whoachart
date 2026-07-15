import { z } from "zod"
import type { NodeType } from "../registry"
import type { SessionLauncher } from "../tinstar"
import type { Marble, ChartNode } from "../types"

export function buildBrief(
  marble: Marble,
  node: ChartNode,
  job: string,
  edges: string[],
  signalUrl: string,
): string {
  return [
    `You are an automated specialist working ONE step of a whoachart flow.`,
    `Work item (marble): ${marble.id} on chart "${marble.chart}", at step "${node.name ?? node.id}".`,
    marble.workpiece ? `Workpiece: ${marble.workpiece}` : "",
    `Context so far: ${JSON.stringify(marble.context)}`,
    ``,
    `Your job (do ONLY this): ${job}`,
    ``,
    `When finished, choose the next edge — one of: ${edges.join(", ")} — and signal completion:`,
    `  curl -X POST ${signalUrl} -H 'Content-Type: application/json' -d '{"next":"<edge>","merge":{"<key>":"<your findings>"}}'`,
    `Use "merge" to hand findings to later steps. Your session may be stopped after you signal.`,
  ].filter(Boolean).join("\n")
}

export const agentConfigSchema = z.object({
  brief: z.string(),
  cli_template: z.string().optional(),
  project: z.string().optional(),
  keep_session: z.boolean().default(false),
})

// Schema-only registration for chart parsing/config validation. The wiring
// (launcher + signal URL) is per-daemon, so the global registry must NOT
// capture it — each Daemon supplies a wired run via the engine's instance-scoped
// node-type overrides (see makeAgentNode). This run throws if a chart is run
// without that wiring (e.g. the headless runner, which has no launcher).
export const agentSchemaNode: NodeType = {
  type: "agent",
  configSchema: agentConfigSchema,
  async run() {
    throw new Error("agent node has no launcher wired (run it through a Daemon)")
  },
}

// Factory: the launcher and signal-URL builder are injected so tests use a
// fake and production uses TinstarClient.
export function makeAgentNode(
  launcher: SessionLauncher,
  signalUrlFor: (m: Marble) => string,
): NodeType {
  return {
    type: "agent",
    configSchema: agentConfigSchema,
    async run(ctx) {
      // keep_session is read by Daemon.signal (session teardown), not here; the
      // cast mirrors the full schema so the omission is intentional, not a miss.
      const cfg = ctx.node.config as { brief: string; cli_template?: string; project?: string; keep_session?: boolean }
      const edges = ctx.outgoing.map((e) => e.name ?? e.to)
      // Session name is scoped to (chart, marble, NODE) — not just (chart, marble).
      // A marble can pass through several agent nodes in sequence (e.g.
      // factory-improve's land-ticket -> evaluate -> land-improvements), and a
      // Tinstar session name is a unique key: a per-marble name made every agent
      // node on a marble ask for the SAME name, so the second node's spawn 409'd
      // against the first's still-live session (guaranteed when keep_session skips
      // teardown, and a teardown race otherwise). The node id keeps distinct nodes
      // independent. Teardown/focus read the stored `_session` (below), not this
      // derivation, so they stay correct without change.
      // NOT covered: a marble that LOOPS BACK into the SAME agent node re-derives
      // this same name and can still collide with its own prior session — a
      // deterministic 409 under keep_session:true (the kept session is never torn
      // down), or a teardown race otherwise. Sequential DISTINCT agent nodes are
      // the supported shape; agent-node self-loops are not (no current chart does
      // this). Reusing a session across a re-entry would need launcher-level
      // resume semantics, out of scope here.
      const name = `wc-${ctx.marble.chart}-${ctx.marble.id}-${ctx.node.id}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
      const { name: sessionName } = await launcher.spawnSession({
        name,
        prompt: buildBrief(ctx.marble, ctx.node, cfg.brief, edges, signalUrlFor(ctx.marble)),
        color: ctx.node.color,
        project: cfg.project,
        cliTemplate: cfg.cli_template,
        // Spawn passively — whoachart's per-step agents shouldn't pull the user's
        // viewport; they can be focused on demand via focus-session. (Ignored by
        // Tinstar until it honors `focus`; harmless before then.)
        focus: false,
      })
      // _session is reserved in context: the live session working this marble.
      return { block: true, merge: { _session: sessionName } }
    },
  }
}
