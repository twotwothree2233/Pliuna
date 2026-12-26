import { translate } from './i18n'
import { useLayoutEffect, useRef } from 'react'
import { managedThemeStyles, themeManagedInlineStyles } from './managed-theme'
import { managedTextStyles, scaleManagedInlineText } from './text-size'
import scrollbarStyles from './scrollbars.css?inline'
import { autoHideScrollbars } from './scrollbars'

export type PublishedFlowContent = { id: string; task_id: string; runtime_epoch: string; view_id: string; revision: number; html: string; css: string }

export function PublishedFlowVersion({ value, onClose }: { value: PublishedFlowContent; onClose(): void }) {
  const root = useRef<HTMLDivElement>(null), title = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    const element = root.current!, shadow = element.shadowRoot ?? element.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = `:host{display:block} [data-view]{overflow-wrap:anywhere;max-width:100%} ${managedTextStyles(value.css)}\n${managedThemeStyles(value.css)}\n${scrollbarStyles}`
    const article = document.createElement('article')
    article.dataset.view = 'v-' + value.view_id
    article.innerHTML = value.html
    for (const control of article.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>('input,button,textarea,select')) control.disabled = true
    article.addEventListener('submit', event => event.preventDefault())
    article.addEventListener('click', event => {
      const link = (event.target as Element).closest('a,area')
      if (!link) return
      event.preventDefault()
      const href = link.getAttribute('href')
      if (href?.startsWith('#')) article.querySelector('#' + CSS.escape(href.slice(1)))?.scrollIntoView({ block: 'nearest' })
    })
    themeManagedInlineStyles(article); scaleManagedInlineText(article)
    shadow.replaceChildren(style, article)
    title.current?.focus()
    return autoHideScrollbars(shadow)
  }, [value])
  return <section className="published-version"><header className="section-heading"><h2 ref={title} tabIndex={-1}>{translate("已发布内容 · 版本")} {value.revision}</h2><button type="button" onClick={onClose}>{translate("回到当前内容")}</button></header><div ref={root} /></section>
}
