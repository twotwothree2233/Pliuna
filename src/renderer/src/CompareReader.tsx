import { translate } from './i18n'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { LearningFragment, LearningLink, LearningLinksRequest } from '../../shared/learning-presentation'
import type { LibraryItem, LibraryPage } from '../../shared/library'
import type { LearningSource } from '../../shared/types'
import { hostRequest } from './host-request'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { MaterialTextPreview } from './MaterialTextPreview'
import { learningBlockAnchor } from './LearningPresentation'
import { CitationReader, citationLocation } from './CitationPreview'

export type CompareTarget = { key?:string; block?:string }
type Props = { task:string; fragment:LearningFragment; target:CompareTarget; article:RefObject<HTMLElement|null>; close():void }
type Page<Item> = Pick<LibraryPage<Item>,'items'|'next_cursor'>
const clamp = (width:number) => Math.max(30,Math.min(62,Math.round(width)))
async function collect<Item>(query:LearningLinksRequest | {type:'host.library';action:'list';scope:'task';task_id:string}, signal:AbortSignal) {
  const items:Item[] = []
  let cursor:string|null = null
  do {
    const result:Page<Item> = await hostRequest({ ...query,limit:100,...(cursor?{cursor}:{}) })
    items.push(...result.items); cursor = result.next_cursor
  } while (cursor && !signal.aborted)
  return items
}

export function CompareReader({target,...props}:Omit<Props,'target'> & {target?:CompareTarget}) {
  const [lastTarget, retain] = useState(target)
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (target) { retain(target); return }
    const fade = panel.current?.getAnimations().find(animation => animation instanceof CSSTransition && animation.transitionProperty === 'flex-basis')
    if (!fade) { retain(undefined); return }
    let current = true
    const finish = () => { if (current) retain(undefined) }
    void fade.finished.then(finish, finish)
    return () => { current = false }
  }, [target])
  const visible = target ?? lastTarget
  return visible ? <Comparison {...props} target={visible} panel={panel} closing={!target} /> : null
}

function Comparison({task,fragment,target,article,close,panel,closing}:Props & {panel:RefObject<HTMLElement|null>; closing:boolean}) {
  const {document_id,version} = fragment
  const [width,resize] = useState(44), [zoom,setZoom] = useState(100), [follow,setFollow] = useState(true)
  const [links,setLinks] = useState<LearningLink[]>(), [assets,setAssets] = useState<LibraryItem[]>([])
  const [selection,select] = useState(target), [manual,setManual] = useState(''), [page,setPage] = useState<number>()
  const [reverse,setReverse] = useState<LearningLink[]>([]), [source,setSource] = useState<LearningSource>()
  const [error,setError] = useState(''), [failed,setFailed] = useState(false)
  const reader = useRef<HTMLDivElement>(null)
  const anchor = (id:string) => document.getElementById(learningBlockAnchor(task,document_id,id))
  const chosen = manual ? undefined : links?.find(link => (!selection.key || link.to.key===selection.key) && (!selection.block || link.from.block_id===selection.block))
  const asset = assets.find(item => item.id===(manual || chosen?.to.resource_id))
  const currentPage = page ?? chosen?.page ?? 1
  const showQuote = chosen && (!chosen.page || chosen.page===currentPage)
  const pause = () => setFollow(false)
  useEffect(() => {
    const controller = new AbortController()
    Promise.all([collect<LearningLink>({type:'host.learning.links',task_id:task,action:'forward',ref:{document_id,version}},controller.signal),
      collect<LibraryItem>({type:'host.library',action:'list',scope:'task',task_id:task},controller.signal)])
      .then(([mapped,items]) => {
        if (controller.signal.aborted) return
        setLinks(mapped); setAssets(items.filter(item => item.accessible && ['PDF',translate("文本")].includes(item.kind)))
      }).catch(() => { if (!controller.signal.aborted) setError(translate("讲义版本或资料已失效，请重新打开。")) })
    return () => controller.abort()
  },[task,document_id,version,fragment])
  useEffect(() => {
    select(target); setManual(''); setPage(undefined); setFollow(true)
  },[target])
  useEffect(() => {
    if (closing || !follow || !links?.length) return
    const scroll = article.current?.closest('.learning-scroll')
    if (!scroll) return
    const update = () => {
      const line = scroll.getBoundingClientRect().top + Math.min(scroll.clientHeight*0.35,180)
      const link = [...links].reverse().find(item => (anchor(item.from.block_id)?.getBoundingClientRect().top ?? Infinity)<=line) ?? links[0]!
      if (link.from.block_id !== chosen?.from.block_id) { select({block:link.from.block_id}); setManual(''); setPage(undefined) }
    }
    if (manual || !selection.block && !selection.key) update()
    const followScroll = () => {
      if (panel.current?.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === 'flex-basis')) return
      update()
    }
    scroll.addEventListener('scroll',followScroll,{passive:true})
    return () => scroll.removeEventListener('scroll',followScroll)
  },[links,follow,chosen,article,closing,panel])
  useLayoutEffect(() => {
    let current = true
    setSource(undefined); setFailed(false); reader.current?.scrollTo(0,0)
    if (chosen) void hostRequest<LearningSource>({type:'host.learning.material.source',task_id:task,material_id:document_id,source_key:chosen.to.key})
      .then(value => { if (current) setSource(value) }).catch(() => { if (current) setFailed(true) })
    return () => { current=false }
  },[chosen,task,document_id,selection])
  useLayoutEffect(() => {
    setReverse([])
    const resource_id = chosen?.to.resource_id ?? asset?.id, hash = chosen?.to.version ?? asset?.resource_ref.version
    if (!resource_id || !hash) return
    const controller = new AbortController()
    const range = chosen?.page || asset?.kind==='PDF' ? {page:currentPage} : chosen ? {start_offset:chosen.to.start_offset,end_offset:chosen.to.end_offset} : {}
    void collect<LearningLink>({type:'host.learning.links',task_id:task,action:'reverse',ref:{resource_id,version:hash,document_id,document_version:version,...range}},controller.signal)
      .then(items => { if (!controller.signal.aborted) setReverse(items) }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  },[task,document_id,version,asset,chosen,currentPage])
  useEffect(() => {
    const node = chosen && anchor(chosen.from.block_id)
    node?.setAttribute('data-compared','true')
    return () => node?.removeAttribute('data-compared')
  },[chosen])
  function locate(link:LearningLink) {
    const node = anchor(link.from.block_id)
    if (!node) { setFailed(true); return }
    pause(); select({block:link.from.block_id,key:link.to.key}); setManual(''); setPage(undefined)
    const marker = node.querySelector<HTMLElement>(`[data-learning-source="${CSS.escape(link.to.key)}"]`) ?? node
    marker.scrollIntoView({block:'center'}); marker.focus({preventScroll:true})
  }
  const pdf = chosen ? source?.original_pdf : asset?.kind==='PDF' ? { resource_id:asset.id,version:asset.resource_ref.version,byte_length:asset.size } : undefined
  return <aside ref={panel} className="compare-reader" inert={closing} aria-label={translate("对照阅读")} style={{flexBasis:closing ? '0%' : `${width}%`}} onKeyDown={event => { if (event.key==='Escape') close() }}>
    <div className="compare-divider" role="separator" aria-orientation="vertical" tabIndex={0} aria-label={translate("拖动调整宽度")} aria-valuemin={30} aria-valuemax={62} aria-valuenow={width}
      onPointerDown={event => {event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId)}} onPointerMove={event => {
        const bounds = panel.current?.parentElement?.getBoundingClientRect()
        if (bounds && event.currentTarget.hasPointerCapture(event.pointerId)) resize(clamp(100*(bounds.right-event.clientX)/bounds.width))
      }} onKeyDown={event => { if (['ArrowLeft','ArrowRight'].includes(event.key)) {event.preventDefault(); resize(clamp(width+(event.key==='ArrowLeft'?2:-2))) } }} />
    <header><strong>{chosen?.label ?? asset?.title ?? translate("对照阅读")}</strong><button aria-label={translate("关闭对照")} onClick={close}>×</button></header>
    <div className="compare-tools">
      <select aria-label={translate("选择对照来源")} value={chosen ? `link:${links?.indexOf(chosen)}` : manual} onChange={event => {
        setFailed(false)
        const value=event.target.value; pause(); setPage(undefined)
        if (value.startsWith('link:')) locate(links![Number(value.slice(5))]!)
        else { setManual(value); select({}) }
      }}>
        <option disabled value="">{translate("选择教材")}</option>
        {!!links?.length && <optgroup label={translate("讲义引用")}>{links.map((link,index) => <option key={index} value={`link:${index}`}>{link.from.label} · {link.label} {citationLocation(link.to,link.page)}</option>)}</optgroup>}
        <optgroup label={translate("手动阅读")}>{assets.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</optgroup>
      </select>
      <button aria-label={translate("缩小")} disabled={zoom<=80} onClick={() => setZoom(zoom-10)}>−</button><span>{zoom}%</span><button aria-label={translate("放大")} disabled={zoom>=140} onClick={() => setZoom(zoom+10)}>+</button>
      <button disabled={!links?.length} aria-pressed={follow && !!links?.length} onClick={() => { if (!follow) { select({}); setPage(undefined); setManual('') } setFollow(!follow) }}>{translate("跟随讲义")}</button>
    </div>
    <div className="compare-scroll" ref={reader} tabIndex={0} onWheel={pause} onTouchMove={pause} onPointerDown={event => { if (event.target===event.currentTarget) pause() }} onKeyDown={event => { if (['PageUp','PageDown','ArrowDown','ArrowUp','Home','End',' '].includes(event.key)) pause() }}>
      {error || failed || (links && !chosen && selection.key) ? <p role="alert">{error || translate("引用来源已不可用，请检查原件和绑定。")}</p> : !links ? <p>{translate("正在定位引用…")}</p> : <>
        {!chosen && !manual && <p>{translate("没有对应引用。")}{assets.length?translate("选择已绑定的教材手动阅读。"):translate("请先绑定文本或 PDF。")}</p>}
        {chosen && !source && <p>{translate("正在读取引用…")}</p>}
        {!!reverse.length && <nav aria-label={translate("对应讲义段落")}>{reverse.map((link,index) => <button key={index} onClick={() => locate(link)}>↔ {link.from.label}</button>)}</nav>}
        <div className="compare-paper" style={{zoom:zoom/100}}>
          {showQuote && source && <section className="compare-quote">
            <button type="button" onClick={() => locate(chosen)}>{citationLocation(source,chosen.page) || translate("原文字节 {0}–{1}", chosen.to.start_offset, chosen.to.end_offset)} {translate("· 返回讲义")}</button>
            <CitationReader key={chosen.to.key} task={task} source={source}/>
          </section>}
          {pdf && <MaterialBinaryPreview key={pdf.resource_id} resourceId={pdf.resource_id} taskId={task} mime="application/pdf" expectedVersion={pdf.version} byteLength={pdf.byte_length} name={source?.label ?? asset?.title ?? translate("教材")} initialPage={currentPage} onPage={next => {pause();setPage(next)}}/>}
          {manual && asset?.kind===translate("文本") && <MaterialTextPreview key={asset.id} taskId={task} resourceId={asset.id} name={asset.title}/>}
        </div>
      </>}
    </div>
  </aside>
}
