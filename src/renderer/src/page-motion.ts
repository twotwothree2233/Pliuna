import { useLayoutEffect, useRef, type RefObject } from 'react'
import './page-motion.css'

export function usePageMotion(root: RefObject<HTMLElement | null>, page: string, options: {
  selector?: string; position?: number; spring?: boolean
} = {}) {
  const { selector, position = 0, spring } = options
  const previous = useRef({ page, position })
  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { page, position }
    if (last.page === page || !page || !root.current) return
    const target = selector ? root.current.querySelector<HTMLElement>(selector) : root.current
    if (!target || document.body.classList.contains('calm') || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const motion = position > last.position ? 'forward' : position < last.position ? 'back' : spring ? 'spring' : 'up'
    target.dataset.pageMotion = motion
    const animation = target.getAnimations().find(item => item instanceof CSSAnimation && item.animationName.startsWith('page-'))
    const clear = () => { delete target.dataset.pageMotion }
    if (!animation) { clear(); return }
    animation.currentTime = 0
    const finish = () => {
      clear()
      animation.removeEventListener('finish', finish)
      animation.removeEventListener('cancel', finish)
    }
    animation.addEventListener('finish', finish)
    animation.addEventListener('cancel', finish)
    return finish
  }, [root, page, position, selector, spring])
}

export function useTabIndicator<ElementType extends HTMLElement = HTMLElement>(selection: string) {
  const ref = useRef<ElementType>(null)
  useLayoutEffect(() => {
    const bar = ref.current
    if (!bar) return
    const button = bar.querySelector<HTMLElement>(':scope > button:is([aria-current=page],[aria-pressed=true])')
    if (!button) { delete bar.dataset.indicator; return }
    const update = () => {
      bar.dataset.indicator = 'on'
      bar.style.setProperty('--tab-x', `${button.offsetLeft}px`)
      bar.style.setProperty('--tab-y', `${button.offsetTop}px`)
      bar.style.setProperty('--tab-width', `${button.offsetWidth}px`)
      bar.style.setProperty('--tab-height', `${button.offsetHeight}px`)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(bar)
    for (const child of bar.children) observer.observe(child)
    return () => observer.disconnect()
  }, [selection])
  return ref
}
