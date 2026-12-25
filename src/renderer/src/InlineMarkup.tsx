import { memo } from 'react'
import { renderInlineContentMarkup } from '../../shared/formatted-content'

export const InlineMarkup = memo(function InlineMarkup({ text }: { text: string }) {
  if (!/[$\\`*_~\[\n]/.test(text)) return <>{text}</>
  return <span className="learning-inline" dangerouslySetInnerHTML={{ __html: renderInlineContentMarkup(text) }} />
})
