import { translate } from './i18n'
import { ShellAppearance } from './NextShell'
import { usePageMotion } from './page-motion'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { StudyContext } from './StudyWorkspace'
import { StudySettings } from './StudySettings'
import { DialogFocus } from './Dialog'
import { ModelSettings, hostRequest, type ModelState } from './ModelSettings'
import { textSizes, type TextSize } from './text-size'
import { WorkspaceIcon } from './WorkspaceIcon'
import { AgentSkills, type SkillNavigation } from './AgentSkills'
export type SettingsPage = 'general' | 'appearance' | 'models' | 'skills' | 'plugins' | 'archive' | 'storage' | 'study' | 'data' | 'about'
const sections: [SettingsPage, string, ...string[]][] = [
  ['general','通用','界面语言','启动时打开','减少动态效果','折叠侧栏'],
  ['appearance','外观','模式','跟随系统','颜色','强调色','讲义底色','讲义字号','文字大小','讲义行宽','显示本节目录'],
  ['models','AI 模型','模型服务','本次模型','回答风格','权限与审批','审批方式','审批模型'],
  ['skills','技能','Skills','我的技能','内置技能','导入技能','SKILL.md'], ['plugins','插件','插件与主流程'],
  ['study','学习','学习偏好','每日目标','复习提醒','每日新卡上限','自动生成卡片','统计时区'],
  ['data','数据与隐私','存储占用'], ['about','关于','版本','检查更新'],
  ['archive','归档'], ['storage','存储与恢复','应用缓存']
]
export function ApplicationSettings({ page, setPage: navigate, close: dismiss, locked, textSize, setTextSize, models, reloadModels, modelId, setModelId, onBusy, plugins, archive, storage, data }: { page: SettingsPage; setPage(page: SettingsPage): void; close(): void; locked: boolean; textSize: TextSize; setTextSize(size: TextSize): void; models: ModelState; reloadModels(): Promise<void>; modelId: string; setModelId(id: string): void; onBusy(busy: boolean): void; plugins: ReactNode; archive: ReactNode; storage: ReactNode; data:ReactNode }) {
  const skills = useRef<SkillNavigation>(null)
  function close() { if (!locked && skills.current?.leave() !== false) dismiss() }
  function setPage(next: SettingsPage) { if (!locked && page !== next && skills.current?.leave() !== false) navigate(next) }
  const [update,setUpdate]=useState('')
  const [search, setSearch] = useState('')
  const [cacheStatus,setCacheStatus] = useState(''), [cacheBusy,setCacheBusy] = useState(false)
  const study = useContext(StudyContext)
  const host = study?.capabilities
  const application = host?.features.some(item => item.id === 'host.application' && item.available)
  const pages = sections.filter(([id]) => id==='data' || id==='about' ? application : id !== 'study' || host?.features.some(item => item.id === 'host.learning.preferences' && item.available))
  const scroll = useRef<HTMLDivElement>(null), heading = useRef<HTMLElement>(null)
  usePageMotion(heading, page, { spring: true })
  useEffect(() => { const app=document.querySelector<HTMLElement>('.app');if(app)app.inert=true;return()=>{if(app)app.inert=false} }, [])
  useEffect(() => { scroll.current?.scrollTo(0,0);heading.current?.querySelector<HTMLElement>('h1,h2')?.focus({preventScroll:true}) },[page])
  useEffect(()=>{onBusy(cacheBusy);return()=>onBusy(false)},[cacheBusy,onBusy])
  useEffect(()=>{const key=(event:KeyboardEvent)=>{const dialogs=document.querySelectorAll('[role=dialog]');if(dialogs.length>1||event.isComposing)return;if(event.key==='Escape'||((event.metaKey||event.ctrlKey)&&event.key===',')){event.preventDefault();if(!locked)close()}};document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key)},[close,locked])
  async function clearCache(type:'host.cache.clear'|'host.directory.clear') {setCacheBusy(true);try{await hostRequest({type});setCacheStatus(translate("缓存已清理，任务、连接和凭据均保留。"))}catch(error){setCacheStatus(String(error))}finally{setCacheBusy(false)}}
  const matches = pages.filter(([, ...terms]) => terms.some(term => [term, translate(term)].some(label => label.toLowerCase().includes(search.trim().toLowerCase()))))
  const category = (id: SettingsPage) => id === 'archive' || id === 'storage' ? 'data' : id
  const link = ([id, label]: typeof sections[number]) => <button type="button" key={id} disabled={locked} aria-current={page === id ? 'page' : undefined}
    data-group={category(page) === id} onClick={() => { setSearch(''); setPage(id) }}>{translate(label)}</button>
  const group = pages.filter(([id]) => category(id) === category(page) && id !== category(id))
  return <DialogFocus><div className="overlay settings-scrim" onClick={event => { if (!locked && event.target === event.currentTarget) close() }}>
    <section className="application-settings" role="dialog" aria-modal="true" aria-label={translate('应用设置')}>
      <button className="settings-close" disabled={locked} aria-label={translate('返回工作台')} title={translate('关闭') + ' Esc'} onClick={close}>×</button>
      <nav className="settings-navigation" aria-label={translate('设置分类')}>
        <h2>{translate('设置')}</h2>
        <label><WorkspaceIcon name="search" /><input type="search" placeholder={translate('搜索设置')} aria-label={translate('搜索设置')} value={search} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !locked && matches[0]) { setPage(matches[0][0]); setSearch('') } }} /></label>
        {matches.filter(([id]) => search.trim() || category(id) === id || !pages.some(([parent]) => parent === category(id))).map(link)}
        {!matches.length && <p>{translate('没有找到相关设置，换个词试试')}</p>}
      </nav>
      <div className="settings-main"><div className="settings-content" ref={scroll}><section className="settings-page" ref={heading}>
  {page==='general' && <><h1>{translate('通用')}</h1><ShellAppearance general /></>}
  {page==='appearance'&&<><h1>{translate('外观')}</h1><ShellAppearance />
    <section className="settings-section" aria-labelledby="text-size-heading"><h2 id="text-size-heading">{translate('文字大小')}</h2>
      <div className="text-size-options" role="radiogroup" aria-labelledby="text-size-heading">{textSizes.map(size => <label key={size} className="text-size-option checkbox-line"><input type="radio" name="text-size" value={size} checked={textSize===size} onChange={()=>setTextSize(size)}/><span>{size}%{size===100?translate('（默认）'):''}</span></label>)}</div>
    </section></>}
  {page==='models'&&<ModelSettings state={models} reload={reloadModels} onBusy={onBusy} selection={{ id: modelId, set: setModelId, locked }}>
    {host && <StudySettings host={host} busy={onBusy} model />}
  </ModelSettings>}
  {page==='skills' && (study && host ? <AgentSkills ref={skills} key={host.workspace_generation} catalog={study} generation={host.workspace_generation}
    monty={host.features.some(feature => feature.id === 'monty' && feature.available)} locked={locked} onBusy={onBusy} /> : <p>{translate('等待工作区连接…')}</p>)}
  {page==='plugins'&&plugins}
  {(page==='data'||page==='about')&&!application&&<p>{translate("当前宿主未提供应用设置，请检查连接或升级宿主。")}</p>}
  {page==='data'&&application&&data}
  {page==='about'&&application&&<><h1>{translate("关于")}</h1><section className="settings-about"><span aria-hidden="true">P</span><h2>Pliuna</h2><small>{translate("版本")} {host?.app_version} · {window.pliuna.transport==='web'?'Web':translate("桌面端")}</small>
    <p>{translate("本地优先的 AI 学习工作区。学习资料和对话保存在本机。使用远程模型时，请求内容会发送到所选服务。")}</p>
    <button onClick={async()=>{
      try { const result=await hostRequest<{current:string;status:string}>({type:'host.application',action:'check_update'}); setUpdate(translate("当前版本 {0}，未配置发布源，暂时无法检查更新。", result.current)) }
      catch { setUpdate(translate("无法连接应用宿主，请稍后重试。")) }
    }}>{translate("检查更新")}</button><p role="status">{update}</p></section></>}
  {page==='archive'&&archive}
  {page==='study' && (host ? <StudySettings host={host} busy={onBusy} /> : <p>{translate("等待工作区连接…")}</p>)}
  {page==='storage'&&<>{storage}<section className="settings-section"><h2>{translate("应用缓存")}</h2><div className="inline-actions"><button disabled={locked} onClick={()=>void clearCache('host.cache.clear')}>{translate("清理缓存（保留数据与凭据）")}</button><button disabled={locked} onClick={()=>void clearCache('host.directory.clear')}>{translate("清理公开模型目录缓存")}</button></div><p role="status">{cacheStatus}</p></section></>}
  {!!group.length && <div className="settings-subpages">{group.map(link)}</div>}
  </section></div></div></section></div></DialogFocus>
}
