import type { ChapterManifest } from '../../shared/contracts.generated'

interface RegionPosition { region?: string; neighbors?: string[] }
interface FocusPosition extends RegionPosition { element: Element; id: string; start?: number | null; end?: number | null; direction?: 'forward' | 'backward' | 'none' | null }
interface ReadingPosition extends RegionPosition { element: Element; id: string; top: number; scroll: HTMLElement }
export interface ChapterPosition { reading?: ReadingPosition; focus?: FocusPosition }
interface ContentRange { id: string; roots: HTMLElement[]; inner: boolean; gap?: { container: HTMLElement; before: Node | null } }

export function chapterElement(host: HTMLElement, selector: string): HTMLElement | null {
  // Only the host-validated mapping grammar is accepted. Structural paths
  // count the published nodes.
  if (selector === ':scope') return host
  if (/^#[A-Za-z][\w-]*$/.test(selector)) return host.querySelector<HTMLElement>('#' + CSS.escape(host.dataset.view + '-' + selector.slice(1)))
  if (!/^:scope(?: > [a-z][a-z0-9-]*:nth-child\([1-9]\d*\))+$/.test(selector)) return null
  let element = host
  for (const step of selector.slice(':scope > '.length).split(' > ')) {
    const match = /^([a-z][a-z0-9-]*):nth-child\(([1-9]\d*)\)$/.exec(step)!
    const child = [...element.children][Number(match[2]) - 1]
    if (!(child instanceof HTMLElement) || child.localName !== match[1]) return null
    element = child
  }
  return element
}

function applicationHost(host: HTMLElement): HTMLElement {
  const root = host.getRootNode()
  return root instanceof ShadowRoot ? root.host as HTMLElement : host
}
function deepestActive(root: Document | ShadowRoot): Element | null {
  const active = root.activeElement
  return active?.shadowRoot ? deepestActive(active.shadowRoot) ?? active : active
}
function atPoint(root: Document | ShadowRoot, x: number, y: number): Element | null {
  const element = root.elementFromPoint(x, y)
  return element?.shadowRoot && element.shadowRoot !== root ? atPoint(element.shadowRoot, x, y) ?? element : element
}
function composedParent(element: Element): Element | null {
  if (element.parentElement) return element.parentElement
  const root = element.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}
function composedContains(container: Element, element: Element): boolean {
  for (let current: Element | null = element; current; current = composedParent(current)) if (current === container) return true
  return false
}
function contentRange(host: HTMLElement, manifest: ChapterManifest | undefined, id: string): ContentRange | undefined {
  const node = manifest?.content_tree?.nodes.find(node => node.node_id === id)
  if (node) {
    const first = chapterElement(host, node.selector), last = chapterElement(host, node.end_selector)
    if (!first || !last || first.parentElement !== last.parentElement) return
    const roots = [first]
    for (let current = first; current !== last;) {
      const next = current.nextElementSibling
      if (!(next instanceof HTMLElement)) return
      roots.push(next)
      current = next
    }
    return { id, roots, inner: first === last && (first === host || /^(?:li|td|th|tr|thead|tbody|tfoot|table|ul|ol|menu)$/.test(first.localName)) }
  }
  const chapter = manifest?.chapters.find(chapter => chapter.region_id === id)
  const body = chapter && chapterElement(host, chapter.body_selector)
  return body ? { id, roots: [body], inner: false } : undefined
}
function rangeContains(range: ContentRange, element: Element): boolean {
  return range.roots.some(root => composedContains(root, element))
}
function nodeNeighbors(manifest: ChapterManifest | undefined, id: string): string[] {
  const tree = manifest?.content_tree
  if (!tree) return []
  const nodes = new Map(tree.nodes.map(node => [node.node_id, node]))
  const result: string[] = []
  for (let node = nodes.get(id); node?.parent_id;) {
    const parent = nodes.get(node.parent_id)
    if (!parent) break
    const index = parent.children.indexOf(node.node_id)
    for (let distance = 1; distance < parent.children.length; distance++) {
      const after = parent.children[index + distance], before = parent.children[index - distance]
      if (after) result.push(after)
      if (before) result.push(before)
    }
    if (parent.node_id !== tree.root_id) result.push(parent.node_id)
    node = parent
  }
  return result
}
function regionFor(host: HTMLElement, manifest: ChapterManifest | undefined, element: Element): RegionPosition {
  for (let current: Element | null = element; current && current !== host; current = composedParent(current)) {
    const region = (current as HTMLElement).dataset.chapterRegion
    if (region) return { region, neighbors: nodeNeighbors(manifest, region) }
  }
  const nodes = [...(manifest?.content_tree?.nodes ?? [])].sort((a, b) => a.span.end - a.span.start - (b.span.end - b.span.start))
  const region = [...nodes.map(node => node.node_id), ...(manifest?.chapters.map(chapter => chapter.region_id) ?? [])].find(id => {
    const range = contentRange(host, manifest, id)
    return range && rangeContains(range, element)
  })
  return region ? { region, neighbors: nodeNeighbors(manifest, region) } : {}
}
function regionElement(host: HTMLElement, manifest: ChapterManifest | undefined, position: RegionPosition): HTMLElement | undefined {
  const tree = manifest?.content_tree
  let id = position.region
  const visited = new Set<string>()
  while (id && !visited.has(id)) {
    visited.add(id)
    const target = contentRange(host, manifest, id)?.roots.find(root => root.getClientRects().length)
    if (target) return target
    const successors = tree?.lineage.find(item => item.previous_node_id === id)?.successor_node_ids
    id = successors?.length === 1 ? successors[0] : undefined
  }
  for (const neighbor of position.neighbors ?? []) {
    const target = contentRange(host, manifest, neighbor)?.roots.find(root => root.getClientRects().length)
    if (target) return target
  }
}
export function captureChapterPosition(host: HTMLElement, manifest?: ChapterManifest): ChapterPosition {
  const result: ChapterPosition = {}
  const scroll = applicationHost(host).closest<HTMLElement>('.workspace-scroll')
  if (scroll) {
    const bounds = scroll.getBoundingClientRect()
    const x = Math.min(bounds.right - 16, Math.max(bounds.left + 16, host.getBoundingClientRect().left + 24))
    const y = Math.max(0, bounds.top) + 24
    let element = atPoint(document, x, y)
    // Inert content is omitted by hit testing while a save is in flight. Its
    // geometry still describes what the reader sees, including a long middle.
    for (const body of host.querySelectorAll<HTMLElement>('[inert]')) {
      if (!body.getClientRects().length) continue
      const containsPoint = (node: Element) => { const rect = node.getBoundingClientRect(); return rect.left <= x && rect.right >= x && rect.top <= y && rect.bottom >= y }
      if (!containsPoint(body)) continue
      element = [...body.querySelectorAll('*')].reverse().find(containsPoint) ?? body
      break
    }
    if (element && element !== scroll && !['HTML', 'BODY'].includes(element.tagName)) {
      // Prefer a stable ID, but keep a live node for unrelated Views. Those
      // nodes survive a replacement and are a better anchor than an old offset.
      element = element.closest('[id]') ?? element
      const region = regionFor(host, manifest, element)
      result.reading = { element, id: element.id, ...region, top: element.getBoundingClientRect().top, scroll }
    }
  }
  const active = deepestActive(document)
  if (active && composedContains(host, active)) {
    const region = regionFor(host, manifest, active)
    result.focus = { element: active, id: active.id, ...region }
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      result.focus.start = active.selectionStart; result.focus.end = active.selectionEnd; result.focus.direction = active.selectionDirection
    }
  }
  return result
}

export function restoreChapterPosition(position: ChapterPosition, host: HTMLElement, manifest?: ChapterManifest, replacement?: HTMLElement): void {
  const reading = position.reading
  if (reading) {
    const existing = reading.element.isConnected && reading.element.getClientRects().length ? reading.element : null
    const byId = reading.id ? host.querySelector<HTMLElement>('#' + CSS.escape(reading.id)) : null
    const target = existing ?? (byId?.getClientRects().length ? byId : null) ?? replacement ?? regionElement(host, manifest, reading)
    if (target) {
      const bounds = reading.scroll.getBoundingClientRect()
      const top = existing || byId === target ? reading.top : Math.max(bounds.top + (target === replacement ? 16 : 1), reading.top)
      reading.scroll.scrollTop += target.getBoundingClientRect().top - top
    }
  }
  const focus = position.focus
  if (!focus) return
  const original = focus.element.isConnected && focus.element.getClientRects().length ? focus.element as HTMLElement : null
  const byId = focus.id ? host.querySelector<HTMLElement>('#' + CSS.escape(focus.id)) : null
  const target = original ?? (byId?.getClientRects().length ? byId : null) ?? replacement ?? regionElement(host, manifest, focus)
  if (!target || !target.getClientRects().length || target.closest('[inert]')) return
  if (!target.matches('input,textarea,select,button,a,[tabindex]')) target.tabIndex = -1
  target.focus({ preventScroll: true })
  if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && focus.start !== undefined) {
    try { target.setSelectionRange(focus.start ?? 0, focus.end ?? 0, focus.direction ?? 'none') } catch { /* A new control may have a non-text input type. */ }
  }
}
