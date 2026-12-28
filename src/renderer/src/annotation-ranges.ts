import { anchorFor, projectText, type Anchor, type Annotation, type TextPiece } from '../../shared/annotations'
import type { LearningFragmentRef } from '../../shared/learning-presentation'

const blockMenus = new WeakMap<MouseEvent, HTMLElement[]>()
export const menuBlocks = (event: MouseEvent) => blockMenus.get(event)

const blockSelector = '[data-annotation-body] > :not(ul,ol,hr), [data-annotation-body] > :is(ul,ol) > li'

export function paintBlockSelection(blocks: HTMLElement[]) {
  const groups = new Map<HTMLElement, { first: HTMLElement; last: HTMLElement }>()
  for (const block of blocks) {
    const body = block.closest<HTMLElement>('[data-annotation-body]')
    if (!body) continue
    const group = groups.get(body)
    if (group) group.last = block
    else groups.set(body, { first: block, last: block })
  }
  for (const [body, { first, last }] of groups) {
    const top = first.getBoundingClientRect().top
    const bottom = last.getBoundingClientRect().bottom
    body.style.setProperty('--selection-top', `${top - body.getBoundingClientRect().top}px`)
    body.style.setProperty('--selection-height', `${bottom - top}px`)
    body.classList.add('cm-block-selected')
  }
  return () => {
    for (const body of groups.keys()) {
      body.classList.remove('cm-block-selected')
      body.style.removeProperty('--selection-top')
      body.style.removeProperty('--selection-height')
    }
  }
}

export function bindRightDrag(article: HTMLElement) {
  const viewport = article.closest<HTMLElement>('.learning-scroll') ?? article
  let cancel: (() => void) | undefined
  let suppress = false, deferred = false
  function start(event: MouseEvent) {
    cancel?.()
    suppress = deferred = false
    const target = event.target
    if (event.button !== 2 || !(target instanceof Element) || !target.closest('[data-annotation-body]') || target.closest('button,input,textarea,a,[contenteditable=true]')) return
    const origin = target.closest<HTMLElement>(blockSelector)
    if (!origin) return
    const selection = document.getSelection()
    if (selection && !selection.isCollapsed && !selection.containsNode(target, true)) selection.removeAllRanges()
    event.preventDefault()
    const listeners = new AbortController()
    const { signal } = listeners
    let frame = 0, startIndex = -1, endIndex = -1
    let blocks: HTMLElement[] = [], selected: HTMLElement[] = []
    let clearSelection: (() => void) | undefined
    let pointer = event
    const extend = () => {
      const bounds = viewport.getBoundingClientRect()
      const bottom = Math.min(bounds.bottom, viewport.querySelector('.study-sections')?.getBoundingClientRect().top ?? bounds.bottom)
      const distance = pointer.clientY < bounds.top + 24 ? pointer.clientY - bounds.top - 24 : Math.max(0, pointer.clientY - bottom + 24)
      const previous = viewport.scrollTop
      if (distance) viewport.scrollTop += Math.max(-18, Math.min(18, distance))
      const position = Math.max(bounds.top, Math.min(bottom, pointer.clientY))
      let index = endIndex < 0 ? startIndex : endIndex
      while (index > 0 && position <= blocks[index - 1]!.getBoundingClientRect().bottom) index--
      while (index + 1 < blocks.length && position >= blocks[index + 1]!.getBoundingClientRect().top) index++
      if (index !== endIndex) {
        endIndex = index
        clearSelection?.()
        selected = blocks.slice(Math.min(startIndex, index), Math.max(startIndex, index) + 1)
        clearSelection = paintBlockSelection(selected)
      }
      if (viewport.scrollTop !== previous) frame = requestAnimationFrame(extend)
    }
    function move(next: MouseEvent) {
      if (!(next.buttons & 2)) return stop()
      if (startIndex < 0) {
        if (Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < 4) return
        blocks = Array.from(article.querySelectorAll<HTMLElement>(blockSelector)).filter(block => block.getClientRects().length)
        startIndex = blocks.indexOf(origin!)
        if (startIndex < 0) return stop()
        selection?.removeAllRanges()
        article.classList.add('selecting-blocks')
      }
      pointer = next
      cancelAnimationFrame(frame)
      extend()
    }
    const finish = (next: MouseEvent) => {
      if (next.button !== 2) return
      stop()
      if (selected.length) {
        const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: next.clientX, clientY: next.clientY })
        blockMenus.set(menu, selected)
        article.dispatchEvent(menu)
      }
      else if (deferred) target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: next.clientX, clientY: next.clientY }))
      else return
      suppress = !deferred
    }
    function stop() {
      cancelAnimationFrame(frame)
      article.classList.remove('selecting-blocks')
      clearSelection?.()
      listeners.abort()
      cancel = undefined
    }
    cancel = stop
    window.addEventListener('mousemove', move, { signal })
    window.addEventListener('mouseup', finish, { signal })
    window.addEventListener('blur', stop, { signal })
    window.addEventListener('keydown', key => {
      if (key.key !== 'Escape') return
      suppress = true
      stop()
    }, { signal })
  }
  function intercept(event: MouseEvent) {
    if (!cancel && !(suppress && event.button === 2)) return
    event.preventDefault()
    event.stopPropagation()
    deferred = !!cancel
    suppress = false
  }
  article.addEventListener('mousedown', start)
  article.addEventListener('contextmenu', intercept, true)
  return () => {
    cancel?.()
    article.removeEventListener('mousedown', start)
    article.removeEventListener('contextmenu', intercept, true)
  }
}

export function articleText(article: HTMLElement, fragment: LearningFragmentRef) {
  const roots = Array.from(article.querySelectorAll<HTMLElement>('[data-annotation-body]'), root => ({
    id: root.closest<HTMLElement>('[data-learning-block]')!.dataset.learningBlock!, root
  }))
  return projectText<Node>(fragment, roots, node => ({ tag: node instanceof Element && node.classList.contains('missing-source') ? 'button' : node.nodeName.toLowerCase(),
    text: node instanceof Text ? node.data : undefined, children: Array.from(node.childNodes) }))
}

export function selectedText(article: HTMLElement, fragment: LearningFragmentRef, range: Range) {
  if (!article.contains(range.commonAncestorContainer) || range.collapsed) return
  const doc = articleText(article, fragment)
  const parts = doc.pieces.filter(part => range.intersectsNode(part.node) &&
    !(range.startContainer === part.node && range.startOffset === part.text.length) && !(range.endContainer === part.node && !range.endOffset))
  const first = parts[0], last = parts.at(-1)
  if (!first || !last || parts.some(part => part.node.parentElement?.closest('details:not([open])'))) return
  const start = { block_id: first.block_id, offset: first.offset + (range.startContainer === first.node ? range.startOffset : 0) }
  const end = { block_id: last.block_id, offset: last.offset + (range.endContainer === last.node ? range.endOffset : last.text.length) }
  const anchor = anchorFor(doc, start, end)
  if (anchor) return { anchor, first: first.node, last: last.node }
}

export function paragraphBounds(pieces: TextPiece<Node>[]) {
  const bounds = new Map<Element, { first: TextPiece<Node>; last: TextPiece<Node> }>()
  for (const piece of pieces) {
    const paragraph = piece.node.parentElement?.closest('p,li:not(:has(ul,ol,p))')
    if (!paragraph || !piece.text.trim()) continue
    const current = bounds.get(paragraph)
    if (current) current.last = piece
    else bounds.set(paragraph, { first: piece, last: piece })
  }
  return bounds
}

export function paintPassage(spans: Range[], group: Highlight, color: string, surfaces: Set<Element>, bounds?: ReturnType<typeof paragraphBounds>) {
  const paragraphs = new Map<Element, Range>()
  if (bounds) {
    const selected = new Map(spans.map(span => [span.startContainer, span]))
    for (const [paragraph, { first, last }] of bounds) {
      const start = selected.get(first.node), end = selected.get(last.node)
      if (!start || !end || first.text.slice(0, start.startOffset).trim() || last.text.slice(end.endOffset).trim()) continue
      paragraph.classList.add(`study-ink-${color}`)
      surfaces.add(paragraph)
      paragraphs.set(paragraph, start)
    }
  }
  const mathRanges = new Map<Element, Range[]>()
  for (const span of spans) {
    const paragraph = span.startContainer.parentElement?.closest('p,li')
    if (paragraph && paragraphs.has(paragraph)) continue
    const math = span.startContainer.parentElement?.closest('.katex > math')
    if (!math) group.add(span)
    else {
      const parts = mathRanges.get(math) ?? []
      parts.push(span)
      mathRanges.set(math, parts)
    }
  }
  for (const [math, parts] of mathRanges) {
    const expression = math.querySelector('semantics')?.firstElementChild
    if (expression && parts.map(part => part.toString()).join('') === expression.textContent) {
      math.classList.add(`study-ink-${color}`)
      surfaces.add(math)
      const equation = math.closest('.formatted-content-equation')
      if (equation && bounds) paragraphs.set(equation, parts[0]!)
    } else for (const part of parts) group.add(part)
  }
  return paragraphs
}

function nextParagraph(block: Element) {
  if (block.nextElementSibling) return block.nextElementSibling
  const body = block.parentElement
  if (!body?.matches('.learning-block > [data-annotation-body]:last-child')) return null
  return body.parentElement?.nextElementSibling?.querySelector(':scope > [data-annotation-body]:first-child > :first-child') ?? null
}

export function mergeParagraphs(paragraphs: ReadonlyMap<Element, { item: Annotation }>) {
  const runs: { first: Element; last: Element; host: HTMLElement }[] = []
  const joined = new Set<Element>()
  const successors = new Map<Element, Element>(), continuations = new Set<Element>()
  for (const [block, { item }] of paragraphs) {
    const next = nextParagraph(block)
    if (!next || paragraphs.get(next)?.item !== item) continue
    successors.set(block, next)
    continuations.add(next)
  }
  for (const block of successors.keys()) {
    if (continuations.has(block)) continue
    const run = [block]
    for (let next = successors.get(block); next; next = successors.get(next)) run.push(next)
    const host = run.find((node): node is HTMLElement => node instanceof HTMLElement && node.matches('p,li'))
    if (!host) continue
    runs.push({ first: block, last: run.at(-1)!, host })
    for (const node of run) joined.add(node)
  }
  if (!runs.length) return
  const resize = () => {
    for (const { first, last, host } of runs) {
      const top = first.getBoundingClientRect().top
      host.style.setProperty('--ink-top', `${top - host.getBoundingClientRect().top}px`)
      host.style.setProperty('--ink-height', `${last.getBoundingClientRect().bottom - top}px`)
    }
  }
  const observer = new ResizeObserver(resize)
  for (const node of joined) {
    node.classList.add('study-ink-joined')
    observer.observe(node)
  }
  for (const { host } of runs) host.classList.add('study-ink-run')
  resize()
  return () => {
    observer.disconnect()
    for (const node of joined) node.classList.remove('study-ink-joined')
    for (const { host } of runs) {
      host.classList.remove('study-ink-run')
      host.style.removeProperty('--ink-top')
      host.style.removeProperty('--ink-height')
    }
  }
}

let clearFocus: (() => void) | undefined

export function locatePassage(article: HTMLElement, spans: Range[], purpose: 'navigation' | 'annotation' = 'navigation') {
  for (const span of spans) {
    const details = span.startContainer.parentElement?.closest('details')
    if (details) details.open = true
  }
  const first = spans[0], scroll = article.closest('.learning-scroll')
  if (first && scroll) {
    scroll.scrollTop += first.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 120
    clearFocus?.()
    if (purpose === 'navigation' && CSS.highlights) {
      const pulse = new Highlight(), formulas = new Set<Element>()
      paintPassage(spans, pulse, 'focus', formulas)
      pulse.priority = 1
      CSS.highlights.set('study-focus', pulse)
      const timer = setTimeout(() => clearFocus?.(), 1400)
      clearFocus = () => {
        clearTimeout(timer)
        for (const math of formulas) math.classList.remove('study-ink-focus')
        if (CSS.highlights.get('study-focus') === pulse) CSS.highlights.delete('study-focus')
        clearFocus = undefined
      }
    }
  }
  return first
}

export function highlightRanges(pieces: TextPiece<Node>[], anchor: Anchor) {
  const ranges: Range[] = []
  let inside = false
  for (const part of pieces) {
    if (part.block_id === anchor.start.block_id) inside = true
    if (!inside) continue
    const start = part.block_id === anchor.start.block_id ? Math.max(0, anchor.start.offset - part.offset) : 0
    const final = part.block_id === anchor.end.block_id
    const end = final ? Math.min(part.text.length, anchor.end.offset - part.offset) : part.text.length
    if (start < end) {
      const range = document.createRange()
      range.setStart(part.node, start); range.setEnd(part.node, end)
      ranges.push(range)
    }
    if (final && part.offset + part.text.length >= anchor.end.offset) break
  }
  return ranges
}
