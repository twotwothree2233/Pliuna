const fadeIn = 150
const fadeOut = 360
const idleDelay = 700

export function autoHideScrollbars(root: Document | ShadowRoot) {
  const motion = matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)')
  const active = new Map<Element, { timer?: number; animation?: Animation }>()

  function hide(element: Element) {
    const state = active.get(element)
    if (!state) return
    window.clearTimeout(state.timer)
    state.animation?.cancel()
    element.removeAttribute('data-pliuna-scrolling')
    active.delete(element)
  }

  function onScroll(event: Event) {
    const element = event.target === document ? document.scrollingElement : event.target
    if (!(element instanceof Element)) return
    let state = active.get(element)
    if (!state) {
      state = {}
      active.set(element, state)
      if (motion.matches && 'registerProperty' in CSS) {
        state.animation = element.animate([{ '--pliuna-scroll-opacity': 0 }, { '--pliuna-scroll-opacity': 1 }], {
          duration: fadeIn, easing: 'cubic-bezier(.25, .1, .35, 1)', fill: 'both'
        })
      } else element.setAttribute('data-pliuna-scrolling', '')
    } else if (state.animation && state.timer === undefined) {
      state.animation.onfinish = null
      state.animation.updatePlaybackRate(1)
      state.animation.play()
    }
    window.clearTimeout(state.timer)
    state.timer = window.setTimeout(() => {
      state.timer = undefined
      if (!state.animation || !motion.matches || !element.isConnected) return hide(element)
      state.animation.onfinish = () => hide(element)
      state.animation.updatePlaybackRate(-fadeIn / fadeOut)
      state.animation.play()
    }, idleDelay)
  }
  root.addEventListener('scroll', onScroll, { capture: true, passive: true })
  return () => {
    root.removeEventListener('scroll', onScroll, true)
    for (const element of active.keys()) hide(element)
  }
}
