import type { ServerT } from '../../lib/i18n/server'

/** Shown once per page, above the first glyph. `everyFlag` where every flag carries cells (explain). */
export function PortabilityLegend({ everyFlag = false, t }: { everyFlag?: boolean; t: ServerT }) {
  return (
    <p className="text-xs text-ink-3">
      <span className="bm-pg mr-1.5" aria-hidden="true">
        <i data-v="yes" />
        <i data-v="differs" />
        <i data-v="no" />
      </span>
      {t(everyFlag ? 'GNU/Linux · FreeBSD · macOS. A hollow cell means that system lacks the flag; a half-filled cell means it behaves differently there. The cells show availability, not identical behavior.' : 'GNU/Linux · FreeBSD · macOS. A hollow cell means that system lacks the flag; a half-filled cell means it behaves differently there. Unmarked flags exist on all three. The cells show availability, not identical behavior.')}
    </p>
  )
}
