import { SIDEBAR_CLOSED_COLUMNS, SIDEBAR_OPEN_COLUMNS } from '../components/man/sidebarColumns'
import { getScrollBehavior, scrollToIdWhenRendered } from '../lib/scroll'
import { BUTTON, h } from './dom'
import { createOverlay, drawer, type Overlay } from './overlay'
import { t } from './i18n'

/** The contents: the sticky sidebar from lg, a drawer below it, the active section, and its marker. */
type TocItem = { id: string; level: number; title: string }

const ACTIVE = 'font-semibold text-ink'
const IDLE = 'text-ink-3 hover:text-ink'

let sidebarOpen = true
let drawerOverlay: Overlay | null = null
let activeId = ''
const navs = new Map<HTMLElement, Map<string, HTMLAnchorElement>>()
export const tocItems: TocItem[] = []
const sections: HTMLElement[] = []

/**
 * The contents follow document order. Read live positions because offscreen
 * blocks settle as they render. Leave 8px either side of the 8rem scroll margin
 * so pressing a bracket again skips the heading we just landed on.
 */
export function adjacentSectionId(direction: 1 | -1): string | undefined {
  let lo = 0
  let hi = sections.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const top = sections[mid]!.getBoundingClientRect().top
    if (direction === 1 ? top <= 136 : top < 120) lo = mid + 1
    else hi = mid
  }
  return sections[direction === 1 ? lo : lo - 1]?.id
}

function swap(el: Element, remove: string, add: string) {
  el.classList.remove(...remove.split(' '))
  el.classList.add(...add.split(' '))
}

function placeMarker(nav: HTMLElement, link: HTMLAnchorElement | undefined) {
  const list = nav.querySelector('ol')
  const wrapper = list?.parentElement
  if (!list || !wrapper) return
  let marker = wrapper.querySelector<HTMLElement>('.bm-toc-marker')
  if (!link) {
    marker?.remove()
    return
  }
  if (!marker) {
    // Beside the list, not in it: an <ol> holds only <li>.
    marker = h('span', { 'aria-hidden': 'true', class: 'bm-toc-marker pointer-events-none absolute left-0 top-0 w-0.5 bg-accent' })
    wrapper.prepend(marker)
  }
  marker.style.transform = `translateY(${link.offsetTop}px)`
  marker.style.height = `${link.offsetHeight}px`
}

function setActiveSection(id: string) {
  for (const [nav, links] of navs) {
    const previous = links.get(activeId)
    const next = links.get(id)
    if (previous && previous !== next) {
      previous.removeAttribute('aria-current')
      swap(previous, ACTIVE, IDLE)
    }
    if (next && next !== previous) {
      next.setAttribute('aria-current', 'location')
      swap(next, IDLE, ACTIVE)
    }
    placeMarker(nav, next)
  }
  activeId = id
}

export function scrollToSection(id: string) {
  setActiveSection(id)
  scrollToIdWhenRendered(id, { behavior: getScrollBehavior(), block: 'start' })
}

function bindNav(nav: HTMLElement, onNavigate?: () => void) {
  const links = [...nav.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
  const byId = new Map(links.map((link) => [decodeURIComponent(link.hash.slice(1)), link]))
  navs.set(nav, byId)
  nav.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const down = e.key === 'ArrowDown' || e.key.toLowerCase() === 'j'
    const up = e.key === 'ArrowUp' || e.key.toLowerCase() === 'k'
    if (!down && !up) return
    // Handled here, so the page's j/k scroll skips it (defaultPrevented).
    e.preventDefault()
    if (!links.length) return
    const index = links.findIndex((l) => l === document.activeElement)
    links[index === -1 ? 0 : (index + (down ? 1 : -1) + links.length) % links.length]?.focus()
  })
  nav.addEventListener('click', (e) => {
    const link = (e.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
    if (!link || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    const id = decodeURIComponent(link.hash.slice(1))
    try {
      window.location.hash = id
    } catch {
      // ignore
    }
    scrollToSection(id)
    onNavigate?.()
  })
  return byId
}

function setSidebar(open: boolean) {
  sidebarOpen = open
  const layout = document.querySelector('[data-bm-layout]')
  if (layout) swap(layout, open ? SIDEBAR_CLOSED_COLUMNS : SIDEBAR_OPEN_COLUMNS, open ? SIDEBAR_OPEN_COLUMNS : SIDEBAR_CLOSED_COLUMNS)
  const expanded = document.querySelector<HTMLElement>('[data-bm-sidebar-open]')
  const collapsed = document.querySelector<HTMLElement>('[data-bm-sidebar-closed]')
  if (expanded) expanded.hidden = !open
  if (collapsed) collapsed.hidden = open
  if (open && activeId) setActiveSection(activeId)
}

function openDrawer() {
  const source = document.querySelector<HTMLElement>('[data-bm-sidebar] nav[data-bm-toc]')
  if (!source) return
  if (!drawerOverlay) {
    drawerOverlay = createOverlay({ label: t('Table of contents'), ...drawer('left', 'p-5') })
    const close = h('button', { type: 'button', class: `${BUTTON.base} ${BUTTON.sm} ${BUTTON.outline}` }, t('Close'))
    close.addEventListener('click', () => drawerOverlay?.close())
    const nav = source.cloneNode(true) as HTMLElement
    nav.querySelector('.bm-toc-marker')?.remove()
    bindNav(nav, () => drawerOverlay?.close())
    drawerOverlay.panel.append(
      h('div', { class: 'flex items-center justify-between' }, h('h2', { class: 'small-caps text-lg font-semibold text-ink' }, t('Contents')), close),
      h('div', { class: 'sr-only' }, t('Jump to a section in this man page.')),
      h('div', { class: '-ml-3.5 mt-4' }, nav),
    )
  }
  drawerOverlay.open()
  setActiveSection(activeId)
}

export function toggleContents() {
  if (window.matchMedia('(min-width: 1024px)').matches) setSidebar(!sidebarOpen)
  else if (drawerOverlay?.isOpen()) drawerOverlay.close()
  else openDrawer()
}

function trackActiveSection() {
  const top = Math.min(...tocItems.map((item) => item.level))
  const els: HTMLElement[] = []
  for (const { id, level } of tocItems) {
    const heading = document.getElementById(id)
    if (!heading) continue
    if (level === top) sections.push(heading)
    els.push(heading)
  }
  if (!els.length || typeof IntersectionObserver === 'undefined') return
  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      const target = visible[0]?.target
      if (target instanceof HTMLElement && target.id) setActiveSection(target.id)
    },
    { root: null, threshold: [0, 1], rootMargin: '-20% 0px -70% 0px' },
  )
  for (const el of els) observer.observe(el)
}

/** Swipe in from the left edge to open the contents on a phone. */
function bindSwipe() {
  let tracking = false
  let opened = false
  let startX = 0
  let startY = 0
  window.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return
    startX = e.touches[0]!.clientX
    startY = e.touches[0]!.clientY
    tracking = startX <= 40
    opened = false
  }, { passive: true })
  window.addEventListener('touchmove', (e) => {
    if (!tracking || opened || window.matchMedia('(min-width: 1024px)').matches) return
    const dx = e.touches[0]!.clientX - startX
    const dy = e.touches[0]!.clientY - startY
    if (dx > 72 && Math.abs(dy) < 36) {
      opened = true
      tracking = false
      openDrawer()
    }
  }, { passive: true })
  const end = () => {
    tracking = false
    opened = false
  }
  window.addEventListener('touchend', end, { passive: true })
  window.addEventListener('touchcancel', end, { passive: true })
}

export function initToc() {
  const sidebar = document.querySelector<HTMLElement>('[data-bm-sidebar] nav[data-bm-toc]')
  if (!sidebar) return
  for (const [id, link] of bindNav(sidebar)) {
    const title = link.title || link.lastElementChild?.textContent || link.textContent || ''
    tocItems.push({ id, level: Number(link.dataset.bmLevel ?? 2), title })
  }
  if (!tocItems.length) return
  document.querySelector('[data-bm-action="collapse-sidebar"]')?.addEventListener('click', () => setSidebar(false))
  document.querySelector('[data-bm-action="expand-sidebar"]')?.addEventListener('click', () => setSidebar(true))
  document.querySelector('[data-bm-action="contents"]')?.addEventListener('click', openDrawer)
  setActiveSection(tocItems[0]!.id)
  trackActiveSection()
  bindSwipe()
}
