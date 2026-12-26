import { memo, useLayoutEffect, useRef } from 'react'
import { renderContentMarkup } from '../../shared/formatted-content'
import { hydrateImages } from './note-images'

export const NoteMarkdown = memo(function NoteMarkdown({ text, task }: { text: string; task: string }) {
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => hydrateImages(body.current!, task), [text, task])
  return <div ref={body} className="formatted-content note-markdown" dangerouslySetInnerHTML={{ __html: renderContentMarkup(text, { noteImages: true }) }} />
})
