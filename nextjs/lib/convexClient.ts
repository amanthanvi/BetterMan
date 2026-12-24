import { ConvexHttpClient } from 'convex/browser'

let client: ConvexHttpClient | null = null

export function getConvexUrl(): string {
  // Convex detects the root test-only Vite dependency when writing local URLs.
  const value = process.env.NEXT_PUBLIC_CONVEX_URL?.trim() || process.env.CONVEX_URL?.trim() || process.env.VITE_CONVEX_URL?.trim()
  if (!value) {
    throw new Error('NEXT_PUBLIC_CONVEX_URL, CONVEX_URL, or VITE_CONVEX_URL is required')
  }
  return value
}

/**
 * The process-wide client, or with a `signal` a client of its own whose requests end with that signal.
 * A client runs its mutations one at a time, so callers that must not wait for each other need their own.
 */
export function getConvexClient(signal?: AbortSignal): ConvexHttpClient {
  if (signal) return new ConvexHttpClient(getConvexUrl(), { fetch: (input, init) => fetch(input, { ...init, signal }) })
  if (!client) client = new ConvexHttpClient(getConvexUrl())
  return client
}
