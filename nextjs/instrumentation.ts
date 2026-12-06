import * as Sentry from '@sentry/nextjs'

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config')
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    // Same init as nodejs; the former edge config was byte-identical.
    await import('./sentry.server.config')
  }
}

export const onRequestError = Sentry.captureRequestError

