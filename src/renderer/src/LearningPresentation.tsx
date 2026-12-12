import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { renderContentMarkup, structuredTitleKey, type parseContentMarkup } from '../../shared/formatted-content'
import { binaryPreviewChunk, binaryPreviewLimit } from '../../shared/material-formats'
import type { LearningBlock, LearningFragment, LearningFragmentOwner, LearningMediaChunk } from '../../shared/learning-presentation'
import { hostRequest } from './ModelSettings'
import './learning-presentation.css'

type Sources = { key: string; label: string; page?: number }[]
type DisplayBlock = LearningFragment['blocks'][number]
export const learningBlockAnchor = (task: string, document: string, block: string) => `learning:${task}:${document}:${block}`
export const learningSectionAnchor = (task: string, document: string, block: string, key: string) => `${learningBlockAnchor(task, document, block)}:section:${encodeURIComponent(key)}`
type ClientBlock = (Exclude<LearningBlock, { kind: 'prediction' }> & { available?: boolean }) | (Omit<Extract<LearningBlock, { kind: 'prediction' }>, 'choices'> & { choices: { label: string }[]; available?: never })
const mediumLabel = { table: '表格', groups: '分组图', image: '图像', frames: '演示', audio: '音频', prediction: '预测题' }
const positionKey = (id: string) => `pliuna:learning-position:${id}`
function restored(id: string): { opened?: boolean; frame?: number } {
  try { return JSON.parse(localStorage.getItem(positionKey(id)) ?? 'null') ?? {} } catch { return {} }
}
function save(id: string, next: ReturnType<typeof restored>) {
  try { localStorage.setItem(positionKey(id), JSON.stringify({ ...restored(id), ...next })) } catch { /* Local UI state is optional. */ }
}

export function useLearningFragment(taskId: string, owner: LearningFragmentOwner, enabled: boolean, cursor?: number, version?: string, receiptId?: string) {
  const [loaded, setLoaded] = useState<{ key: string; fragment: LearningFragment } | null>(null)
  const message = 'message_id' in owner ? owner.message_id : undefined, object = 'object_id' in owner ? owner.object_id : undefined, material = 'material_id' in owner ? owner.material_id : undefined
  const candidate_id = 'candidate_id' in owner ? owner.candidate_id : undefined
  const key = `${taskId}:${message ?? object ?? material}:${candidate_id ?? ''}:${version ?? ''}:${receiptId ?? ''}`
  useEffect(() => {
    if (!enabled) { setLoaded(null); return }
    let current = true, timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const fragment = await hostRequest<LearningFragment>({ type: 'host.learning.fragment', task_id: taskId,
          ...(material ? { material_id: material, ...(version ? { version } : {}) } : message ? { message_id: message } : { object_id: object!, purpose: 'representation', ...(candidate_id ? { candidate_id } : {}) }) })
        if (current) setLoaded(prior => prior?.key === key && prior.fragment.version === fragment.version && prior.fragment.blocks.length === fragment.blocks.length &&
          fragment.blocks.every((block, i) => block.id === prior.fragment.blocks[i]?.id && block.available === prior.fragment.blocks[i]?.available) ? prior : { key, fragment })
      } catch { if (current) setLoaded(null) }
      if (current) timer = setTimeout(refresh, 2200)
    }
    void refresh()
    return () => { current = false; clearTimeout(timer) }
  }, [enabled, key, taskId, message, object, material, cursor, version])
  return enabled && loaded?.key === key ? loaded.fragment : null
}

export function LearningPresentation({ fragment, taskId, owner, sources, onSource, afterBlock, markup }: { fragment: LearningFragment; taskId: string; owner: LearningFragmentOwner; sources?: Sources;
  onSource?(key: string, trigger: HTMLElement): void; afterBlock?(block: DisplayBlock): ReactNode; markup?: ReadonlyMap<string, ReturnType<typeof parseContentMarkup>> }) {
  const [exportState, setExportState] = useState('')
  async function exportText() {
    try {
      const { text } = await hostRequest<{ text: string }>({ type: 'host.learning.fragment.export', task_id: taskId, ...owner, document_id: fragment.document_id, version: fragment.version })
      const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' })), download = document.createElement('a')
      download.href = url; download.download = '学习片段.md'; download.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setExportState('已准备离线文字。')
    } catch { setExportState('此片段已更新或不可用，请重新打开。') }
  }
  return <div className="learning-presentation formatted-content" data-learning-fragment={fragment.document_id}>
    {fragment.blocks.map(block => {
      const anchor = learningBlockAnchor(taskId, fragment.document_id, block.id), resourceIdentity = `${anchor}:${block.revision}`
      const formatted = markup?.get(block.id)?.render(false, heading => learningSectionAnchor(taskId, fragment.document_id, block.id, heading.key), true)
      return <div key={anchor} className="learning-block" id={anchor} data-learning-block={block.id} tabIndex={-1}>
        {block.title && (markup ? <h3 id={learningSectionAnchor(taskId, fragment.document_id, block.id, structuredTitleKey)} data-learning-section={structuredTitleKey} tabIndex={-1}>{block.title}</h3> : <h3>{block.title}</h3>)}{block.kind === 'markdown' ? (block.expand_label ? <details><summary>{block.expand_label}</summary>
          <Markup text={block.fallback} formatted={formatted} sources={sources} onSource={onSource} /></details> : <Markup text={block.fallback} formatted={formatted} sources={sources} onSource={onSource} />)
          : block.kind === 'exercise' ? (!afterBlock && <Markup text={block.fallback} sources={sources} onSource={onSource} />)
          : <Medium key={resourceIdentity} identity={resourceIdentity} taskId={taskId} owner={owner} fragment={fragment} block={block} sources={sources} onSource={onSource} />}
        {afterBlock?.(block)}</div>
    })}
    <div className="inline-actions"><button type="button" onClick={() => void exportText()}>保存离线文字</button>{exportState && <span role="status">{exportState}</span>}</div>
  </div>
}

const Markup = memo(function Markup({ text, formatted, sources, onSource }: { text: string; formatted?: string; sources?: Sources; onSource?(key: string, trigger: HTMLElement): void }) {
  const html = formatted ?? renderContentMarkup(text, { sources })
  const rendered = useMemo(() => ({ __html: html }), [html])
  return <div dangerouslySetInnerHTML={rendered} onClick={event => {
    const trigger = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-learning-source]') : null
    const key = trigger?.getAttribute('data-learning-source')
    if (key && trigger) onSource?.(key, trigger)
  }} />
})

function Medium({ identity, taskId, owner, fragment, block, sources, onSource }: { identity: string; taskId: string; owner: LearningFragmentOwner; fragment: LearningFragment;
  block: DisplayBlock; sources?: Sources; onSource?(key: string, trigger: HTMLElement): void }) {
  const [opened, setOpened] = useState(() => restored(identity).opened ?? (block.kind === 'groups' || block.kind === 'table'))
  const [choice, setChoice] = useState<'media' | 'text'>('media')
  const [payload, setPayload] = useState<{ version: string; block?: ClientBlock; failed?: boolean }>()
  const { version, document_id } = fragment
  const message_id = 'message_id' in owner ? owner.message_id : undefined, object_id = 'object_id' in owner ? owner.object_id : undefined, material_id = 'material_id' in owner ? owner.material_id : undefined
  const candidate_id = 'candidate_id' in owner ? owner.candidate_id : undefined
  useEffect(() => {
    if (!opened || choice !== 'media') return
    let current = true
    void hostRequest<ClientBlock>({ type: 'host.learning.block', task_id: taskId, document_id, version, block_id: block.id,
      ...(material_id ? { material_id } : message_id ? { message_id } : { object_id: object_id!, purpose: 'representation', ...(candidate_id ? { candidate_id } : {}) }) })
      .then(body => { if (current) setPayload({ version, block: body }) }, () => { if (current) setPayload({ version, failed: true }) })
    return () => { current = false }
  }, [opened, choice, version, document_id, block.id, taskId, message_id, object_id, material_id, candidate_id])
  const current = payload, body = current?.block
  const data = body && (body.kind === 'image' || body.kind === 'audio') && block.available === false ? { ...body, available: false } : body
  const label = mediumLabel[block.kind as keyof typeof mediumLabel]
  const toggle = () => { save(identity, { opened: !opened }); if (!opened) setPayload(undefined); setOpened(!opened) }
  return <section id={identity} className="learning-medium" aria-label={label}>
    {!opened || choice === 'text' || !data || current?.failed ? <Markup text={block.fallback} sources={sources} onSource={onSource} /> : null}
    <div className="inline-actions"><button type="button" aria-expanded={opened} aria-controls={`${identity}:content`} onClick={toggle}>{opened ? `收起${label}` : `查看${label}`}</button>
      {opened && <button type="button" onClick={() => setChoice(choice === 'text' ? 'media' : 'text')}>{choice === 'text' ? `使用${label}` : '使用文字'}</button>}
    </div>
    <div id={`${identity}:content`}>
      {opened && choice === 'media' && (data ? <BlockView key={identity} data={data} identity={identity} load={offset => hostRequest<LearningMediaChunk>({
        type: 'host.learning.media', task_id: taskId, ...owner, document_id, version, block_id: block.id, offset,
      })} predict={choice => hostRequest<{ feedback: string }>({ type: 'host.learning.predict', task_id: taskId, ...owner, document_id, version, block_id: block.id, choice })} />
        : <p role="status">{current?.failed ? '补充内容不可用，可以继续阅读文字。' : `正在读取${label}…`}</p>)}
    </div>
  </section>
}

function BlockView({ data, identity, load, predict }: { data: ClientBlock; identity: string; load(offset: number): Promise<LearningMediaChunk>; predict(choice: number): Promise<{ feedback: string }> }) {
  if (data.kind === 'table') return <div className="learning-table-scroll" tabIndex={0} role="region" aria-label={data.label}><table><caption>{data.label}</caption><thead><tr>{data.columns.map((cell, index) => <th key={index} scope="col">{cell}</th>)}</tr></thead>
    <tbody>{data.rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody></table></div>
  if (data.kind === 'groups') {
    const total = data.inside.reduce((sum, item) => sum + item.count, 0), outside = data.outside.reduce((sum, item) => sum + item.count, 0)
    return <figure className="learning-group"><figcaption>{data.label}</figcaption>
      <p>{data.conditioning}（{total}）</p>
      <div className="learning-count-bar" aria-hidden="true">{data.inside.filter(item => item.count).map((item, i) => <span key={i} style={{ flexGrow: item.count }}>{item.count}</span>)}</div>
      <ul>{data.inside.map((item, i) => <li key={i}>{item.label}：{item.count}</li>)}</ul>
      {data.outside.length > 0 && <p>条件之外（{outside}）：{data.outside.map(item => `${item.label} ${item.count}`).join('，')}</p>}
      <Markup text={`${data.fallback}\n\n$\\frac{${data.favorable}}{${total}}$`} />
    </figure>
  }
  if (data.kind === 'frames') return <Frames data={data} identity={identity} />
  if (data.kind === 'prediction') return <Prediction data={data} predict={predict} />
  if (data.kind === 'audio' || data.kind === 'image') return <MediaAsset data={data} load={load} />
  return null
}

function Frames({ data, identity }: { data: Extract<LearningBlock, { kind: 'frames' }>; identity: string }) {
  const [frame, setFrame] = useState(() => Math.max(0, Math.min(restored(identity).frame ?? 0, data.frames.length - 1)))
  const [playing, setPlaying] = useState(false), [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const figure = useRef<HTMLElement>(null)
  const value = data.frames[frame]!
  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const change = () => { setReduced(media.matches); if (media.matches) setPlaying(false) }
    const hide = () => { if (document.hidden) setPlaying(false) }
    const offline = () => setPlaying(false)
    const visibility = new IntersectionObserver(entries => { if (entries[0]?.isIntersecting === false) setPlaying(false) })
    if (figure.current) visibility.observe(figure.current)
    media.addEventListener('change', change); document.addEventListener('visibilitychange', hide); window.addEventListener('offline', offline)
    return () => { visibility.disconnect(); media.removeEventListener('change', change); document.removeEventListener('visibilitychange', hide); window.removeEventListener('offline', offline) }
  }, [])
  useEffect(() => {
    save(identity, { frame })
    if (!playing || reduced) return
    if (frame === data.frames.length - 1) { setPlaying(false); return }
    const timer = setTimeout(() => setFrame(value => value + 1), 850)
    return () => clearTimeout(timer)
  }, [data.frames.length, frame, identity, playing, reduced])
  return <figure className="learning-frames" ref={figure}>
    <figcaption>{data.label}</figcaption>
    {data.diagram === 'pendulum' ? <svg className={playing && !reduced ? 'learning-frame-motion' : ''} viewBox="0 0 240 125" aria-hidden="true">
      <line x1="120" y1="20" x2="120" y2="108" stroke="currentColor" strokeDasharray="2 5" opacity=".35" />
      <g style={{ transform: `rotate(${value.position * 65}deg)` }}><line x1="120" y1="20" x2="120" y2="99" stroke="currentColor" strokeWidth="2" />
        <circle cx="120" cy="102" r="8" fill="currentColor" /></g><circle cx="120" cy="20" r="4" fill="currentColor" />
    </svg> : <svg className={playing && !reduced ? 'learning-frame-motion' : ''} viewBox="0 0 240 32" aria-hidden="true">
      <line x1="12" y1="16" x2="228" y2="16" stroke="currentColor" opacity=".35" />
      <g style={{ transform: `translateX(${value.position * 105}px)` }}><circle cx="120" cy="16" r="7" fill="currentColor" /></g>
    </svg>}
    <p aria-live={playing ? 'off' : 'polite'}><strong>{value.label}</strong>：{value.description}</p>
    <div className="inline-actions">
      {data.frames.map((item, i) => <button type="button" key={i} aria-pressed={i === frame} onClick={() => { setPlaying(false); setFrame(i) }}>{item.label}</button>)}
      {!reduced && <button type="button" onClick={() => {
        if (playing) { setPlaying(false); return }
        if (frame === data.frames.length - 1) setFrame(0)
        setPlaying(true)
      }}>{playing ? '暂停' : frame > 0 && frame < data.frames.length - 1 ? '继续播放' : '播放一次'}</button>}
    </div>
  </figure>
}

function Prediction({ data, predict }: { data: Extract<ClientBlock, { kind: 'prediction' }>; predict(choice: number): Promise<{ feedback: string }> }) {
  const [selected, setSelected] = useState<number>(), [feedback, setFeedback] = useState('')
  const sequence = useRef(0)
  const choose = (choice: number) => {
    const next = ++sequence.current
    setSelected(choice); setFeedback('正在查看反馈…')
    void predict(choice).then(result => { if (sequence.current === next) setFeedback(result.feedback) }, () => { if (sequence.current === next) setFeedback('暂时无法查看反馈。') })
  }
  return <fieldset><legend>{data.label}</legend><div className="inline-actions">
    {data.choices.map((item, i) => <button key={i} type="button" aria-pressed={i === selected} onClick={() => choose(i)}>{item.label}</button>)}
  </div><div role="status">{feedback && <Markup text={feedback} />}</div></fieldset>
}

function MediaAsset({ data, load }: { data: LearningBlock & { kind: 'audio' | 'image'; available?: boolean }; load(offset: number): Promise<LearningMediaChunk> }) {
  const [url, setUrl] = useState(''), [failed, setFailed] = useState(false), [enabled, setEnabled] = useState(data.kind === 'image')
  const currentLoad = useRef(load), audio = useRef<HTMLAudioElement>(null)
  currentLoad.current = load
  useEffect(() => {
    if (!enabled || !data.available) return
    let current = true
    async function fetchAsset() {
      let offset = 0, mime = '', byteLength = 0
      const parts: string[] = []
      do {
        const part = await currentLoad.current(offset)
        if (!current) return
        if (!offset) { mime = part.mime; byteLength = part.byte_length }
        const bytes = Math.min(binaryPreviewChunk, byteLength - offset)
        if (!mime.startsWith(`${data.kind}/`) || part.mime !== mime || !bytes || byteLength > binaryPreviewLimit || part.byte_length !== byteLength || part.offset !== offset ||
          part.base64.length !== 4 * Math.ceil(bytes / 3) || part.next_offset !== (offset + bytes < byteLength ? offset + bytes : null)) throw Error('Invalid media response')
        parts.push(part.base64); offset = part.next_offset ?? -1
      } while (offset >= 0)
      if (current) setUrl(`data:${mime};base64,${parts.join('')}`)
    }
    void fetchAsset().catch(() => { if (current) setFailed(true) })
    return () => { current = false }
  }, [enabled, data.available, data.kind])
  useEffect(() => {
    const pause = () => { if (document.hidden || !navigator.onLine) audio.current?.pause() }
    document.addEventListener('visibilitychange', pause); window.addEventListener('offline', pause)
    return () => { document.removeEventListener('visibilitychange', pause); window.removeEventListener('offline', pause) }
  }, [])
  useEffect(() => {
    if (!audio.current) return
    const visibility = new IntersectionObserver(entries => { if (entries[0]?.isIntersecting === false) audio.current?.pause() })
    visibility.observe(audio.current)
    return () => visibility.disconnect()
  }, [url])
  if (failed || !data.available) return <><Markup text={data.fallback} /><p role="status">{data.kind === 'audio' ? '音频不可用。可以参考文字，听辨尚未完成。' : '图像不可用，已显示文字说明。'}</p></>
  return <figure><figcaption>{data.label}</figcaption>
    {url ? data.kind === 'audio' ? <audio ref={audio} controls preload="none" src={url} aria-label={data.label} onError={() => setFailed(true)} />
      : <img src={url} alt={data.fallback} onError={() => setFailed(true)} /> : enabled ? <p role="status">正在读取{data.kind === 'audio' ? '音频' : '图像'}…</p>
      : <button type="button" onClick={() => setEnabled(true)}>加载音频</button>}
    {(data.caption || data.kind === 'audio') && <Markup text={data.caption ?? data.fallback} />}
  </figure>
}
