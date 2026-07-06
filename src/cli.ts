#!/usr/bin/env bun
import { DEFAULT_PORT } from "./types"
export { DEFAULT_PORT } // re-exported for existing importers (main.ts, tests)

export interface CliArgs {
  cmd: string
  action?: string // sub-action for multi-verb commands (e.g. `daemon <action>`)
  json?: boolean // `--json`: machine-readable output (e.g. `daemon status --json`)
  force?: boolean // `--force`: override the systemd-managed guard on daemon verbs
  chart?: string
  marble?: string
  context?: Record<string, unknown>
  merge?: Record<string, unknown>
  next?: string
  workpiece?: string
  start?: string
  port: number
}

export function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = []
  const flags = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith("--")) {
      const key = a.slice(2)
      // `--json`/`--force` are valueless booleans — don't swallow the next token
      // as their value (every other flag here is key+value).
      if (key === "json" || key === "force") flags.set(key, "true")
      else flags.set(key, argv[++i] ?? "")
    } else {
      positional.push(a)
    }
  }
  const cmd = positional[0] ?? "help"
  let port = DEFAULT_PORT
  if (flags.has("port")) {
    port = Number(flags.get("port"))
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`invalid --port: ${flags.get("port")} (expected an integer 0–65535)`)
    }
  }
  const args: CliArgs = { cmd, port }

  if (cmd === "daemon") args.action = positional[1]
  if (flags.has("json")) args.json = true
  if (flags.has("force")) args.force = true
  if (cmd === "submit" || cmd === "marbles") args.chart = positional[1]
  if (cmd === "signal" || cmd === "annotate") { args.chart = positional[1]; args.marble = positional[2] }
  if (flags.has("next")) args.next = flags.get("next")
  if (flags.has("merge")) {
    try {
      args.merge = JSON.parse(flags.get("merge")!)
    } catch (err) {
      throw new Error(`invalid --merge JSON: ${err}`)
    }
  }
  if (flags.has("workpiece")) args.workpiece = flags.get("workpiece")
  if (flags.has("start")) args.start = flags.get("start")
  if (flags.has("context")) {
    try {
      args.context = JSON.parse(flags.get("context")!)
    } catch (err) {
      throw new Error(`invalid --context JSON: ${err}`)
    }
  }
  return args
}

async function main(argv: string[]): Promise<void> {
  const a = parseArgs(argv)
  const base = `http://localhost:${a.port}`
  if (a.cmd === "daemon") {
    // Lifecycle management of the local daemon PROCESS — not an HTTP call to a
    // running one. Owns its own exit code (start-failed, etc.).
    const { runDaemonCommand } = await import("./daemonctl")
    process.exit(await runDaemonCommand(a.action, a.port, { json: a.json, force: a.force }))
  } else if (a.cmd === "charts") {
    const res = await fetch(`${base}/api/charts`)
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "reload") {
    // Pick up chart files dropped into the store dir since boot — no restart.
    const res = await fetch(`${base}/api/charts/reload`, { method: "POST" })
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "collections") {
    // Parity with `charts`: list registered collections so an agent/operator can
    // discover them from the CLI, not just the browser UI or by reading the API.
    const res = await fetch(`${base}/api/collections`)
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "collections-reload") {
    // Parity with `reload`: pick up collection manifests dropped into the
    // collections dir since boot — no restart.
    const res = await fetch(`${base}/api/collections/reload`, { method: "POST" })
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "submit") {
    if (!a.chart) throw new Error("usage: whoachart submit <chart> [--context json] [--workpiece path]")
    const res = await fetch(`${base}/api/charts/${a.chart}/marbles`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ context: a.context, workpiece: a.workpiece, start: a.start }),
    })
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "marbles") {
    if (!a.chart) throw new Error("usage: whoachart marbles <chart>")
    const res = await fetch(`${base}/api/charts/${a.chart}/marbles`)
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "signal") {
    if (!a.chart || !a.marble) throw new Error("usage: whoachart signal <chart> <marble> --next <edge> [--merge json]")
    const res = await fetch(`${base}/api/charts/${a.chart}/marbles/${a.marble}/signal`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ next: a.next, merge: a.merge }),
    })
    console.log(JSON.stringify(await res.json(), null, 2))
  } else if (a.cmd === "annotate") {
    // Merge context into a marble WITHOUT advancing it past its gate — inject a
    // decision brief while the operator looks at the blocked marble.
    if (!a.chart || !a.marble || !a.merge) {
      throw new Error("usage: whoachart annotate <chart> <marble> --merge json")
    }
    const res = await fetch(`${base}/api/charts/${a.chart}/marbles/${a.marble}/context`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ merge: a.merge }),
    })
    console.log(JSON.stringify(await res.json(), null, 2))
  } else {
    console.log("usage: whoachart <daemon|charts|reload|collections|collections-reload|submit|marbles|signal|annotate> [...]  (--port N)\n       whoachart daemon <start|stop|restart|status>")
  }
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).catch((err) => {
    console.error(String(err))
    process.exit(1)
  })
}
