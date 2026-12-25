import { memo, useLayoutEffect, useRef } from 'react'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import '../../shared/formatted-content.css'
import './practice-content.css'

export const PracticeContent = memo(function PracticeContent({ text }: { text: string }) {
  const content = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const root = content.current!
    const formulas = Array.from(root.querySelectorAll<HTMLElement>('.katex'))
    if (!formulas.length) return
    let width = 0
    function fit() {
      if (width === root.clientWidth) return
      width = root.clientWidth
      if (!width) return
      for (const formula of formulas) formula.style.removeProperty('zoom')
      const ratios = formulas.map(formula => {
        const available = Math.min(width, formula.parentElement!.clientWidth || width)
        return Math.min(1, available / (formula.offsetWidth + 2))
      })
      formulas.forEach((formula, index) => { formula.style.zoom = String(ratios[index]) })
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(root)
    return () => observer.disconnect()
  }, [text])
  return <span ref={content} className="practice-content formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(text) }} />
})
