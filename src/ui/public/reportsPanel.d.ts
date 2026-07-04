// Type declarations for the run-reports panel client module (DOM-tested from bun).
export function mountReportsPanel(opts?: {
  host?: Element
  api?: (path: string) => string
}): { unmount(): void }
