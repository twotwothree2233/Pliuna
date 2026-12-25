import './dialog-motion.css'

export function fadeDialog(element: HTMLElement, finish: () => void) {
  element.inert = true
  element.classList.add('dialog-exiting')
  const fade = element.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'opacity')
  if (fade) void fade.finished.then(finish, finish)
  else finish()
}
