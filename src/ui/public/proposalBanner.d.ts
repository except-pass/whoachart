// Type declarations for the pending-proposal banner client module (DOM-tested from bun).
export function mountProposalBanner(opts?: {
  host?: Element
  api?: (path: string) => string
  pollMs?: number
}): { unmount(): void }
