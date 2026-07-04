import { writeFile, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sanitizeSessionName } from "./supervisor"

export interface ArtifactPlacement {
  name?: string
  sessionId?: string
  spaceId?: string
  color?: string
  position?: { x: number; y: number }
  size?: { width: number; height: number }
  nearNodeId?: string
  slot?: number | string
  snapToSession?: boolean
}

export interface ArtifactRef {
  artifactId: string
  widgetId: string
}

export interface ArtifactSink {
  postArtifact(html: string, placement?: ArtifactPlacement): Promise<ArtifactRef>
  putArtifact(artifactId: string, html: string): Promise<boolean>
  deleteArtifact(artifactId: string): Promise<void>
}

export interface SpawnSessionOpts {
  name: string
  prompt: string
  color?: string
  project?: string
  cliTemplate?: string
  worktree?: boolean
  // Tinstar space to place the session in (supervisor sessions). Forwarded in the
  // create body; Tinstar honors it where supported, else the session lands in the
  // active space (best-effort, same degradation as widget placement).
  spaceId?: string
  // When false, ask Tinstar to spawn the session WITHOUT pulling the canvas
  // viewport to it — so whoachart's background sessions (supervisor, per-step
  // agents) don't yank the user's focus. Forwarded in the create body; Tinstar
  // honors it where supported (default there is focus:true = today's behavior),
  // else it's an ignored field and the session focuses as before.
  focus?: boolean
  // Born-hidden session: off the canvas, hierarchy, and inbox, but fully
  // commandable (enterPrompt below). Forwarded in the create body; a Tinstar
  // without background-session support ignores the field and the session spawns
  // visible — degraded but functional, same style as spaceId/focus above.
  background?: boolean
}

// Thrown by spawnSession on a non-OK response. Carries the HTTP status so
// callers can branch — notably a 409 (name already taken) needs different
// handling (clear the stale session and respawn) than a transient failure.
export class SpawnSessionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "SpawnSessionError"
  }
}

// Minimal surface for spawning/stopping agent sessions — injectable for tests.
export interface SessionLauncher {
  spawnSession(opts: SpawnSessionOpts): Promise<{ name: string }>
  stopSession(name: string): Promise<void>
  // Permanently remove a session record by name (DELETE, not stop). A stopped
  // session still holds its name and 409s a same-name create, so respawning a
  // supervisor after a daemon restart needs this to clear the stale record.
  deleteSession(name: string): Promise<void>
  // Deliver a prompt to an ALREADY-RUNNING session (doorbells, heartbeats, the
  // retro). Best-effort: resolves false on any failure, never throws — callers
  // treat delivery as lossy and lean on their own backstops. CAVEAT: Tinstar's
  // enter-prompt is raw tmux send-keys and returns 200 whenever the session
  // exists, even while the CLI is still booting (the text vanishes) — a true
  // return does NOT prove the prompt was seen.
  enterPrompt(name: string, text: string): Promise<boolean>
}

export interface EnsureWidgetOpts {
  url: string
  title?: string
  color?: string
  // Tinstar space to place the widget in. Omitted → Tinstar uses the active
  // space (today's behavior). Set → the daemon's isolation footprint
  // (WHOACHART_SPACE) lands here instead of the user's primary workspace.
  spaceId?: string
}

// Canvas-side controls the daemon uses: keep one widget per chart pointing at
// the daemon's UI, pan the user's canvas to a session, resolve/create the
// space widgets live in, and remove a widget on teardown.
export interface CanvasControl {
  ensureBrowserWidget(opts: EnsureWidgetOpts): Promise<{ widgetId: string }>
  panToSession(sessionName: string): Promise<"ok" | "no-run" | "unreachable">
  // Resolve a space NAME to its id, creating the space when create=true and it
  // doesn't exist. Returns null on any failure so callers can fall back.
  ensureSpace(name: string, create?: boolean): Promise<string | null>
  // Remove a browser widget by id. Best-effort: returns false on failure.
  deleteBrowserWidget(id: string): Promise<boolean>
  // Raw Tinstar state snapshot (sessions, runs, widgets…). OPTIONAL because
  // minimal canvas fakes don't need it; consumers (the run manager's boot
  // sweep) probe and skip when absent. null = Tinstar unreachable.
  getState?(): Promise<Record<string, unknown> | null>
}

export class TinstarClient implements ArtifactSink, SessionLauncher, CanvasControl {
  constructor(private baseUrl = "http://localhost:5273") {}

  private async writeTemp(html: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "whoachart-art-"))
    const path = join(dir, "view.html")
    await writeFile(path, html)
    return path
  }

  async postArtifact(html: string, placement: ArtifactPlacement = {}): Promise<ArtifactRef> {
    const path = await this.writeTemp(html)
    const res = await fetch(`${this.baseUrl}/api/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, ...placement }),
    })
    const body = (await res.json().catch(() => ({}))) as any
    if (!res.ok || !body?.ok) {
      throw new Error(`postArtifact failed: ${res.status} ${JSON.stringify(body)}`)
    }
    return { artifactId: body.data.artifactId, widgetId: body.data.widgetId }
  }

  async putArtifact(artifactId: string, html: string): Promise<boolean> {
    const path = await this.writeTemp(html)
    const res = await fetch(`${this.baseUrl}/api/artifacts/${artifactId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    })
    if (!res.ok) return false
    const body = (await res.json().catch(() => ({}))) as any
    return body?.ok !== false
  }

  async deleteArtifact(artifactId: string): Promise<void> {
    await fetch(`${this.baseUrl}/api/artifacts/${artifactId}`, { method: "DELETE" }).catch(() => {})
  }

  async spawnSession(opts: SpawnSessionOpts): Promise<{ name: string }> {
    // Canonical sanitizer shared with the run manager (supervisor.ts) — the
    // manager must KNOW the final name for tracking/reaping, so a private copy
    // here could silently diverge from what callers believe they spawned.
    const name = sanitizeSessionName(opts.name)
    const res = await fetch(`${this.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The kickoff prompt MUST be in the creation request — a separate
      // prompt POST races CLI boot and is silently dropped.
      body: JSON.stringify({ ...opts, name, backend: "tmux" }),
      // Bounded: the run manager's retry loop only advances when this call
      // SETTLES — a hung (not refused) Tinstar would otherwise stall spawning
      // forever while doorbells buffer.
      signal: AbortSignal.timeout(30_000),
    })
    const body = (await res.json().catch(() => ({}))) as any
    if (!res.ok || body?.ok === false) {
      throw new SpawnSessionError(`spawnSession failed: ${res.status} ${JSON.stringify(body)}`, res.status)
    }
    return { name }
  }

  async stopSession(name: string): Promise<void> {
    await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(name)}/stop`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000), // shutdown paths await this — never hang them
    }).catch(() => {})
  }

  async deleteSession(name: string): Promise<void> {
    // Best-effort, mirroring stopSession: a 404 (already gone) or unreachable
    // Tinstar must not throw. The name is the same one passed to spawnSession,
    // already sanitized to [a-z0-9-], so encodeURIComponent is just belt-and-braces.
    await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(name)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(10_000), // reaper/sweep callers assume bounded settling
    }).catch(() => {})
  }

  async enterPrompt(name: string, text: string): Promise<boolean> {
    // Body key is `prompt` — Tinstar's route ignores anything else (a `{text}`
    // body "succeeds" and delivers nothing). Timeout-bounded so a hung Tinstar
    // can't pile up in-flight deliveries behind the caller's serial queue.
    const res = await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(name)}/enter-prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: text }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null)
    if (!res || !res.ok) return false
    const body = (await res.json().catch(() => ({}))) as any
    return body?.ok !== false
  }

  async ensureBrowserWidget(opts: EnsureWidgetOpts): Promise<{ widgetId: string }> {
    const stateRes = await fetch(`${this.baseUrl}/api/state`)
    const state = (await stateRes.json().catch(() => ({}))) as any
    // Dedupe within the TARGET space. A same-url widget in a DIFFERENT space
    // must be a cache miss: reusing it would (a) defeat WHOACHART_SPACE
    // confinement and (b) make the daemon track — then delete on teardown — a
    // widget living in the user's primary workspace.
    const existing = (state?.browserWidgets ?? []).find(
      (w: any) => w?.url === opts.url && (opts.spaceId == null || w?.spaceId === opts.spaceId),
    )
    if (existing) return { widgetId: existing.id }

    const res = await fetch(`${this.baseUrl}/api/browser-widgets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    })
    const body = (await res.json().catch(() => ({}))) as any
    if (!res.ok || body?.ok === false) {
      throw new Error(`ensureBrowserWidget failed: ${res.status} ${JSON.stringify(body)}`)
    }
    return { widgetId: body.data.id }
  }

  // Resolve a space by name (GET /api/spaces), creating it (POST /api/spaces)
  // when create=true and it's absent. Returns null on any failure — daemon
  // startup falls back to active-space placement, teardown treats it as "no
  // such space, nothing to do".
  async ensureSpace(name: string, create = true): Promise<string | null> {
    // Timeout-bounded: ensureSpace is awaited synchronously in daemon.start()
    // before the daemon serves traffic, so a hung Tinstar must not block boot.
    const spaces = await fetch(`${this.baseUrl}/api/spaces`, { signal: AbortSignal.timeout(5000) })
      .then((r) => (r.ok ? (r.json() as Promise<{ data?: Array<{ id?: string; name?: string }> }>) : Promise.reject(new Error(`spaces ${r.status}`))))
      .catch(() => null)
    if (!spaces) return null
    const found = (spaces.data ?? []).find((s) => s?.name === name)
    if (found?.id) return found.id
    if (!create) return null
    const res = await fetch(`${this.baseUrl}/api/spaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => null)
    if (!res || !res.ok) return null
    const body = (await res.json().catch(() => ({}))) as any
    return body?.data?.id ?? null
  }

  async deleteBrowserWidget(id: string): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/api/browser-widgets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }).catch(() => null)
    return !!res && res.ok
  }

  // Raw Tinstar state snapshot (browserWidgets, runs, sessions, …). Returns
  // null when unreachable. Used by teardown to enumerate a space's contents.
  async getState(): Promise<Record<string, any> | null> {
    return fetch(`${this.baseUrl}/api/state`, { signal: AbortSignal.timeout(5000) })
      .then((r) => (r.ok ? (r.json() as Promise<Record<string, any>>) : Promise.reject(new Error(`state ${r.status}`))))
      .catch(() => null)
  }

  async panToSession(sessionName: string): Promise<"ok" | "no-run" | "unreachable"> {
    // A session is focusable only if Tinstar still has a run for it — the
    // frontend resolves the focus directive by matching run.sessionId. If the
    // run is gone, the broadcast would silently no-op, so report it instead.
    const state = await fetch(`${this.baseUrl}/api/state`)
      .then((r) => (r.ok ? (r.json() as Promise<{ runs?: Array<{ sessionId?: string }> }>) : Promise.reject(new Error(`state ${r.status}`))))
      .catch(() => null)
    if (!state) return "unreachable"
    if (!(state.runs ?? []).some((r) => r?.sessionId === sessionName)) return "no-run"
    const res = await fetch(`${this.baseUrl}/api/canvas/viewport`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "focus", sessionName }),
    }).catch(() => null)
    return res && res.ok ? "ok" : "unreachable"
  }
}
