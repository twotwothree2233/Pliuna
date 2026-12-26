import type { ReactNode, Ref } from 'react'

export function PassageList({ children, ref }: { children: ReactNode; ref?: Ref<HTMLDivElement> }) {
  return <div ref={ref} className="passage-list" onWheel={event => {
    if (!event.deltaX && !event.ctrlKey && !event.shiftKey) event.currentTarget.scrollLeft += event.deltaY
  }}>{children}</div>
}
