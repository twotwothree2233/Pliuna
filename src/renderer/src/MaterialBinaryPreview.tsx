import { translate } from './i18n'
import { lazy, Suspense, useEffect, useState } from 'react'
import { binaryPreviewChunk, binaryPreviewLimit, libraryPreviewLimit } from '../../shared/material-formats'
import { hostRequest } from './ModelSettings'
import type { MaterialPosition } from '../../shared/learning-guidance'

const MaterialPdfPreview = lazy(() => import('./MaterialPdfPreview'))
type Chunk = { base64: string; mime: string; offset: number; next_offset: number | null; byte_length: number; content_version: string }

export function MaterialBinaryPreview({ taskId, resourceId, name, mime, byteLength, expectedVersion, library, initialPage, onPage, onGuide }: { taskId: string; resourceId: string; name: string; mime: string; byteLength: number; expectedVersion?: string; library?: boolean; initialPage?: number; onPage?(page:number):void; onGuide?(value: MaterialPosition): void }) {
  const [payload, setPayload] = useState('')
  const [version, setVersion] = useState<string>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(100)
  const tooLarge = byteLength > (library ? libraryPreviewLimit : binaryPreviewLimit)
  useEffect(() => {
    if (!byteLength || tooLarge) return
    let active = true
    setError('')
    async function load() {
      const pieces: string[] = []
      let version = expectedVersion
      // The chunk size is divisible by three, so only the last piece has base64 padding.
      for (let offset = 0; offset < byteLength && active; offset += binaryPreviewChunk) {
        const part = await hostRequest<Chunk>(library && expectedVersion ? { type: 'host.library', action: 'preview', id: resourceId, version: expectedVersion, offset } : { type: 'material.read', representation: 'preview', task_id: taskId, resource_id: resourceId, offset })
        const next = offset + binaryPreviewChunk
        const expected = Math.min(binaryPreviewChunk, byteLength - offset)
        if (part.mime !== mime || part.offset !== offset || part.byte_length !== byteLength || !part.base64 || !part.content_version ||
            (version !== undefined && version !== part.content_version) ||
            part.base64.length !== 4 * Math.ceil(expected / 3) || part.next_offset !== (next < byteLength ? next : null)) throw Error('Invalid preview response')
        version = part.content_version
        pieces.push(part.base64)
      }
      if (active) { setPayload(pieces.join('')); setVersion(version) }
    }
    void load().catch((reason: { code?: string }) => {
      if (active) setError(reason.code === 'UNSUPPORTED_REPRESENTATION' ? translate("文件内容与格式不符。") : translate("无法读取文件预览。"))
    })
    return () => { active = false }
  }, [taskId, resourceId, mime, byteLength, tooLarge, attempt, expectedVersion, library])

  if (!byteLength) return <p className="muted">{translate("文件为空。")}</p>
  if (tooLarge) return <p className="muted">{library ? translate('文件超过 16 MiB，无法直接预览。') : translate("此文件超过 8 MB，已保存原件。")}</p>
  if (error) return <p className="error" role="alert">{error} <button onClick={() => { setPayload(''); setError(''); setAttempt(value => value + 1) }}>{translate("重试")}</button></p>
  const loading = <p className="record-caption" role="status">{translate("正在加载预览…")}</p>
  if (!payload) return loading
  if (mime === 'application/pdf') return <Suspense fallback={loading}><MaterialPdfPreview base64={payload} name={name} initialPage={initialPage} onPage={onPage}
    onGuide={onGuide && version ? async page => onGuide(await hostRequest<MaterialPosition>({ type: 'host.learning.page', task_id: taskId, resource_id: resourceId, version, page })) : undefined} /></Suspense>
  const src = `data:${mime};base64,${payload}`
  const mediaError = () => setError(translate('无法播放此媒体。'))
  if (mime.startsWith('audio/')) return <audio controls preload="metadata" aria-label={name} src={src} onError={mediaError} />
  if (mime.startsWith('video/')) return <video controls playsInline preload="metadata" aria-label={name} src={src} onError={mediaError} />
  const image = <img className="material-image" alt={name} src={src} onError={() => setError(translate("无法解码此图片。"))} />
  if (!library) return image
  return <>
    <div className="material-format-tools">
      <button aria-label={translate('缩小')} disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}>−</button>
      <button onClick={() => setZoom(100)}>{zoom}%</button>
      <button aria-label={translate('放大')} disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}>＋</button>
    </div>
    <div className="library-image"><div style={{ width: `${zoom}%` }}>{image}</div></div>
  </>
}
