'use client'

import { useLinkStatus } from 'next/link'

// Section routes have no loading boundary. Mark the parent Next link until
// its payload lands. Manual links use the browser's document navigation.
export function LinkPendingHint() {
  const { pending } = useLinkStatus()
  return <span hidden data-bm-link-pending={pending ? '' : undefined} />
}
