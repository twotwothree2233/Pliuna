import { translate, language } from './i18n'
import { useEffect, useRef, useState } from 'react'
import { hostRequest } from './host-request'
export { hostRequest }
import type { ModelConfiguration } from '../../shared/contracts.generated'
import { thinkingLevels, thinkingLabel as display, type Thinking } from '../../shared/thinking'
import type { CapabilityReport, ModelChannel } from '../../runtime/model/channels'
import type { ModelCatalogue } from '../../runtime/model/adapter'
import type { ConnectionTest } from '../../runtime/model/service'
import { WorkspaceIcon } from './WorkspaceIcon'
import './model-settings.css'
import { modelMetadata, officialProviders } from '../../runtime/model/metadata'
import { modelErrorMessage } from './model-errors'
import { DialogFocus } from './Dialog'
import { ModelCatalogueDialog } from './ModelCatalogueDialog'
import { ApprovalSettings } from './ApprovalSettings'
export interface ModelOption extends ModelConfiguration { revision: number; roles: ('main' | 'approval' | 'compaction')[]; occupied: boolean; credential_storage: 'plain-file' | 'system-secure' | 'memory-only'; credential_missing: boolean; connection_test?: ConnectionTest; capabilities?: CapabilityReport }
export interface ChannelOption extends ModelChannel { revision: number; remembered: boolean; credential_missing: boolean; occupied: boolean }
export interface ModelState { models: ModelOption[]; channels?: ChannelOption[]; storage?: { available: boolean; backend: string; error?: string }; approval: { mode: 'manual' | 'assisted'; model_id: string }; features?: { view_replacement: boolean; learning_harness?: boolean; monty?: boolean } }
export const availableModels = (models: ModelOption[]) => models.filter(model => !model.credential_missing)
const presets = () => ([
  { protocol: 'openai', name: 'OpenAI', api: 'Chat Completions', url: 'https://api.openai.com/v1' },
  { protocol: 'anthropic', name: 'Anthropic', api: 'Messages', url: 'https://api.anthropic.com/v1' },
] as const)
const limitLabels = () => ([['request_timeout_ms',translate("单请求超时（毫秒）")],['response_bytes',translate("单请求响应流累计字节")]] as const)
function ThinkingControl({protocol, value, onChange}: {protocol: ModelConfiguration['protocol']; value: Thinking; onChange(value: Thinking): void}) {
  const [levels] = useState(() => thinkingLevels(protocol, value))
  const selected = levels.indexOf(value)
  return <div className="thinking-control" role="group" aria-label={translate('思考等级')}>
    <div className="thinking-heading">{translate('思考等级')}</div>
    <div className="thinking-scale">
      <input type="range" min={0} max={levels.length - 1} step={1} value={selected} style={{width:`calc(${100 - 100 / levels.length}% + 16px)`}}
        aria-label={translate('思考等级')} aria-valuetext={display(value)} onChange={event=>onChange(levels[event.currentTarget.valueAsNumber]!)} />
      {levels.map((level, index) => <button key={level} type="button" tabIndex={-1} aria-pressed={index === selected}
        data-position={index < selected ? 'before' : index === selected ? 'selected' : 'after'} onClick={()=>onChange(level)}>
        <span aria-hidden="true" />{display(level)}
      </button>)}
    </div>
  </div>
}
export function ModelSettings({ state, reload, onBusy, selection, children }: { children?: React.ReactNode; state: ModelState; reload(): Promise<void>; onBusy?(busy: boolean): void; selection: { id: string; set(id: string): void; locked: boolean } }) {
  const [busy, setBusy] = useState(false), active = useRef<string | null>(null), [status, setStatus] = useState('')
  const [channel, setChannel] = useState<ModelChannel & { key: string; reuse: boolean; remember: boolean; existing: boolean } | null>(null)
  const [editor, setEditor] = useState<{ channelId: string; id: string; existing: boolean; name: string; model: string; context: string; output: string; limits: Record<string,string>; metadata?: ModelConfiguration['metadata']; thinking: Thinking; parameter: NonNullable<ModelConfiguration['thinking_parameter']> } | null>(null)
  const [catalogue, setCatalogue] = useState<{ channelId: string; data: ModelCatalogue } | null>(null)
  const [expanded, setExpanded] = useState<Record<string,boolean>>({})
  const channels = state.channels ?? []
  const editorChannel = channels.find(item => item.id === editor?.channelId)
  const directoryProvider = editorChannel && officialProviders[editorChannel.base_url.replace(/\/$/, '')]
  const [refreshNeeded, setRefreshNeeded] = useState(false)
  const catalogueChannel = channels.find(c => c.id === catalogue?.channelId)
  useEffect(() => () => { if (active.current) void hostRequest({ type:'model.cancel', operation_id:active.current }).catch(() => {}) }, [])
  const [statusTarget, setStatusTarget] = useState<'models' | 'approval'>('models')
  async function operation(work: (id: string) => Promise<void>, target: 'models' | 'approval' = 'models') {
    if (active.current) return
    setStatusTarget(target)
    const id = crypto.randomUUID(); active.current=id; setBusy(true); onBusy?.(true); setStatus(translate("处理中…"))
    setRefreshNeeded(false)
    try { await work(id) } catch(error) { setStatus(modelErrorMessage(error)); setRefreshNeeded(true) }
    finally { try { await reload() } catch { setStatus(translate("状态查询失败；请重新查询，不自动重发操作。")); setRefreshNeeded(true) }; active.current=null;setBusy(false);onBusy?.(false) }
  }
  async function cancel() { if (active.current) { try { await hostRequest({type:'model.cancel',operation_id:active.current});setStatus(translate("已请求取消，正在等待清理。")) } catch(error) {setStatus(modelErrorMessage(error))} } }
  function addModel(c: ChannelOption, m?: ModelOption, candidate?: ModelCatalogue['models'][number]) {
    setStatus('')
    setEditor({thinking:m?.thinking_mode ?? 'disabled',parameter:m?.thinking_parameter??'thinking',
      channelId:c.id,id:m?.id??crypto.randomUUID(),existing:!!m,name:m?.display_name??m?.wire_model_id??candidate?.id??'',model:m?.wire_model_id??candidate?.id??'',context:String(m ? m.context_tokens ?? '' : candidate?.context_tokens ?? ''),output:m?.max_output_tokens===undefined?(candidate?.max_output_tokens===undefined?'':String(candidate.max_output_tokens)):String(m.max_output_tokens),limits:Object.fromEntries(Object.entries(m?.limits??{}).map(([k,v])=>[k,String(v)])),metadata:m?.metadata??modelMetadata(candidate,catalogue?.data.fetched_at,candidate?{context:false,output:false}:{context:true,output:true})})
  }
  const modal = (title: string, body: React.ReactNode, close: () => void) => <DialogFocus><div className="overlay"><section className="modal model-modal" role="dialog" aria-modal="true" aria-label={title} onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();if(!busy)close()}}}>
    <header><h2>{title}</h2>{editorChannel && <span className="model-provider">{editorChannel.name}</span>}<button aria-label={translate('关闭')} disabled={busy} onClick={close}>×</button></header>
    {body}
    {status && <p role="status" className="settings-operation-status">{status}</p>}
    {busy && <button onClick={()=>void cancel()}>{translate('取消当前操作')}</button>}
  </section></div></DialogFocus>
  const available = availableModels(state.models)
  const modelLabel = (model: ModelOption) => `${channels.find(c => c.id === model.channel_id)?.name ?? new URL(model.base_url).host} / ${model.display_name ?? model.wire_model_id}`
  function newChannel(preset?: ReturnType<typeof presets>[number]) {
    setStatus('')
    setChannel({ id: crypto.randomUUID(), name: preset?.name ?? '', base_url: preset?.url ?? '', protocol: preset?.protocol ?? 'openai', compatibility_profile: 'chat-max-tokens', key: '', reuse: false, remember: !!state.storage?.available && !state.storage.error, existing: false })
  }
  function discover(c: ChannelOption) {
    void operation(async id => {
      const data = await hostRequest<ModelCatalogue>({ type: 'model.channel.discover', channel_id: c.id, operation_id: id, confirm_external_processing: true })
      setCatalogue({ channelId: c.id, data }); setStatus('')
    })
  }
  function removeModel(model: ModelOption) {
    if (!confirm(translate("移除此模型？渠道连接和其他模型保留。"))) return
    void operation(async () => { await hostRequest({ type: 'model.remove', model_id: model.id }); setStatus(translate("模型已移除。")) })
  }
  function saveApproval({ mode, model_id }: ModelState['approval']) {
    return operation(async () => {
      try { await hostRequest({ type: 'approval.configure', mode, model_id, confirm_external_processing: mode === 'assisted' }) }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'CONFIGURATION_BUSY') throw Error(translate("执行期间无法修改审批设置。"))
        throw error
      }
      setStatus(translate("已保存"))
    }, 'approval')
  }
  return <div className="model-settings-content">
      <h1>{translate('AI 模型')}</h1>
      <section className="model-current setting-row" aria-labelledby="current-model-heading">
        <h2 id="current-model-heading">{translate("当前主模型")}</h2>
        <select aria-label={translate("本次模型")} value={selection.id} disabled={!available.length || selection.locked || busy} onChange={e => selection.set(e.target.value)}>
          <option value="" disabled>{available.length ? translate("选择主模型") : translate("尚无可用模型")}</option>
          {available.map(model => <option key={model.id} value={model.id}>{modelLabel(model)}</option>)}
        </select>
      </section>
      {children}
      <ApprovalSettings saved={state.approval} models={available.map(model => ({ id: model.id, label: modelLabel(model) }))}
        locked={selection.locked || busy} status={statusTarget === 'approval' ? status : ''} onSave={saveApproval} />
      <section className="model-channels" aria-labelledby="model-channels-heading">
        <header className="model-channels-heading">
          <h2 id="model-channels-heading">{translate("服务渠道")}</h2>
          <button className="primary" disabled={busy} onClick={() => newChannel()}>{translate("＋ 添加渠道")}</button>
        </header>
        {!channels.length && <div className="model-presets">{presets().map(preset =>
          <button key={preset.protocol} disabled={busy} onClick={() => newChannel(preset)}>
            <strong>{preset.name}</strong><small>{preset.api}</small><WorkspaceIcon name="plus" />
          </button>
        )}</div>}
        {channels.map(c => {
          const models = state.models.filter(m => m.channel_id === c.id)
          const open = expanded[c.id] !== false
          return <section className="model-channel" key={c.id} id={`model-channel-${c.id}`} aria-label={c.name}>
            <header className="model-channel-heading">
              <button className="model-channel-toggle" aria-expanded={open} onClick={() => setExpanded(old => ({ ...old, [c.id]: !open }))}>
                <span className="model-channel-chevron" aria-hidden="true" />
                <span><strong>{c.name}</strong><small title={c.base_url}>{c.base_url}</small></span>
              </button>
              <div className="channel-credentials" data-missing={c.credential_missing}>{c.credential_missing ? translate("缺少凭据") : c.remembered ? translate("已记住连接") : translate("仅本次运行")}</div>
              <button disabled={busy || c.occupied} onClick={() => setChannel({ ...c, key: '', reuse: !c.credential_missing, remember: c.remembered, existing: true })}><WorkspaceIcon name="settings" />{translate("渠道设置")}</button>
            </header>
            {open && <div className="model-channel-body" data-reopened={expanded[c.id] === true}>
              {models.length ? <ul className="model-channel-list" aria-label={translate("{0} 的模型", c.name)}>{models.map(m => {
                const name = m.display_name ?? m.wire_model_id
                const state = m.credential_missing ? 'missing' : m.connection_test?.status
                return <li className="channel-model" key={m.id} data-current={m.id === selection.id}>
                  <div className="model-row-name">
                    <div><strong>{name}</strong>{m.id === selection.id && <span className="model-current-tag">{translate("当前主模型")}</span>}</div>
                    <small>{name !== m.wire_model_id && <><code>{m.wire_model_id}</code> · </>}{m.context_tokens === undefined ? translate("上下文容量未知") : `${m.context_tokens.toLocaleString(language())} tokens`}{m.occupied && translate(" · 使用中")}</small>
                  </div>
                  {state && <span className="model-connection-state" data-state={state} title={m.connection_test?.status === 'failed' ? modelErrorMessage(m.connection_test.code) : undefined}>
                    {state === 'missing' ? translate('缺少凭据') : state === 'connected' ? translate('已连通') : translate('连接失败')}
                  </span>}
                  <div className="model-row-actions">
                    <button disabled={busy || m.occupied || m.credential_missing} onClick={() => void operation(async id => {
                      await hostRequest({ type:'model.test', model_id:m.id, confirm_cost:true, operation_id:id })
                      setStatus(translate('{0} · 连接成功', m.display_name ?? m.wire_model_id))
                    })}>{translate('测试连接')}</button>
                    <button disabled={busy || m.occupied} onClick={() => addModel(c, m)} aria-label={translate("编辑模型 {0}", name)}>{translate("编辑")}</button>
                    <button className="model-remove" disabled={busy || m.occupied} onClick={() => removeModel(m)}>{translate("移除")}</button>
                  </div>
                </li>
              })}</ul> : <p className="model-channel-empty">{translate("此渠道还没有模型。")}</p>}
              <footer className="model-channel-actions">
                <button disabled={busy || c.credential_missing} onClick={() => discover(c)}><WorkspaceIcon name="search" />{translate("发现模型")}</button>
                <button disabled={busy || c.occupied || c.credential_missing} onClick={() => addModel(c)}>{translate("＋ 添加模型")}</button>
              </footer>
            </div>}
          </section>
        })}
      </section>
    {(refreshNeeded || state.storage?.error) && <button disabled={busy} onClick={() => void operation(async () => { setStatus(translate('已重新查询配置。')) })}>{translate('刷新')}</button>}
    {statusTarget === 'models' && <div className="model-operation"><div role="status" className="settings-operation-status">{status}</div>{busy && !channel && !editor && <button onClick={() => void cancel()}>{translate("取消当前连接或测试")}</button>}</div>}
    {channel&&modal(channel.existing?translate("渠道设置"):translate("添加渠道"),<form className="channel-form" onSubmit={e=>{e.preventDefault();void operation(async()=>{await hostRequest({type:'model.channel.configure',channel:{...(channel.protocol?{protocol:channel.protocol}:{}),id:channel.id,name:channel.name.trim(),base_url:channel.base_url.trim(),compatibility_profile:channel.compatibility_profile},api_key:channel.key,use_saved_credential:channel.reuse&&!channel.key,remember_connection:channel.remember,confirm_memory_only:true,...(channel.remember?{confirm_plaintext_storage:true as const}:{})});setChannel(null);setStatus(translate("渠道已保存，所属模型共用连接。"))})}}>
      {channel.protocol && channel.protocol !== 'ollama' && <fieldset className="model-choice">
        <legend>{translate('服务协议')}</legend>
        <div>{presets().map(preset => <button type="button" key={preset.protocol} disabled={busy} aria-pressed={channel.protocol === preset.protocol} onClick={() => {
          if (channel.protocol === preset.protocol) return
          const previous = presets().find(item => item.protocol === channel.protocol)
          setChannel({ ...channel, protocol: preset.protocol, compatibility_profile: 'chat-max-tokens',
            name: channel.name === previous?.name ? preset.name : channel.name,
            base_url: !channel.base_url || channel.base_url === previous?.url ? preset.url : channel.base_url, key: '', reuse: false })
        }}>{preset.protocol === 'openai' ? translate('OpenAI 兼容') : preset.name}</button>)}</div>
      </fieldset>}
      <label>{translate("渠道名称")}<input autoFocus required value={channel.name} onChange={e=>setChannel({...channel,name:e.target.value})}/></label>
      <label>{translate("服务 Base URL")}<input type="url" required value={channel.base_url} onChange={e=>setChannel({...channel,base_url:e.target.value,reuse:channel.existing&&channels.find(item=>item.id===channel.id)?.protocol===channel.protocol&&!channels.find(c=>c.id===channel.id)?.credential_missing&&channels.find(c=>c.id===channel.id)?.base_url===e.target.value})}/></label>
      <label>API Key<input required={!channel.reuse && presets().some(item => item.protocol === channel.protocol && item.url === channel.base_url.trim().replace(/\/$/,''))} type="password" autoComplete="off" value={channel.key} placeholder={channel.reuse?translate("留空复用渠道凭据"):translate("无认证服务可留空")} onChange={e=>setChannel({...channel,key:e.target.value})}/></label>
      <div className="setting-row">
        <div><b><label htmlFor="remember-channel">{translate('记住渠道连接')}</label></b>
          <small id="channel-storage-hint">{channel.remember ? translate('密钥将以明文保存在本机。') : translate('仅本次运行')}</small>
        </div>
        <input id="remember-channel" aria-describedby="channel-storage-hint" type="checkbox" disabled={busy||((!state.storage?.available||!!state.storage.error)&&!channel.remember)} checked={channel.remember} onChange={event=>setChannel({...channel,remember:event.target.checked})}/>
      </div>
      {channel.protocol !== 'anthropic' && <details className="model-advanced">
        <summary>{translate('高级设置')}</summary>
        <label className="channel-profile">{translate('输出上限参数名')}<select value={channel.compatibility_profile} onChange={event=>setChannel({...channel,compatibility_profile:event.target.value as ModelChannel['compatibility_profile']})}><option value="chat-max-tokens">max_tokens</option><option value="chat-max-completion-tokens">max_completion_tokens</option></select></label>
      </details>}
      <footer>
        {channel.existing&&state.models.some(m=>m.channel_id===channel.id)&&<button className="danger" type="button" disabled={busy} onClick={()=>{if(!confirm(translate("删除此渠道全部模型的凭据？保留连接参数，相关模型将无法发送请求。")))return;const id=state.models.find(m=>m.channel_id===channel.id)!.id;void operation(async()=>{await hostRequest({type:'model.credential.delete',model_id:id,confirm:true});setChannel(null);setStatus(translate("渠道凭据已删除。"))})}}>{translate("删除渠道凭据")}</button>}
        {channel.existing&&!state.models.some(m=>m.channel_id===channel.id)&&<button className="danger" type="button" disabled={busy} onClick={()=>{if(confirm(translate("删除此空渠道及其凭据？")))void operation(async()=>{await hostRequest({type:'model.channel.remove',channel_id:channel.id});setChannel(null);setStatus(translate("空渠道已删除。"))})}}>{translate("删除空渠道")}</button>}
        <button type="button" disabled={busy} onClick={()=>setChannel(null)}>{translate('取消')}</button>
        <button className="primary" disabled={busy||(channel.remember&&(!state.storage?.available||!!state.storage.error))}>{translate('保存渠道')}</button>
      </footer>
    </form>,()=>setChannel(null))}
    {editor && editorChannel && modal(editor.existing ? translate('编辑模型') : translate('添加模型'), <form className="channel-form" onSubmit={event => {
      event.preventDefault()
      void operation(async () => {
        await hostRequest({ type:'model.channel.model', channel_id:editorChannel.id, configuration:{
          id:editor.id, channel_id:editorChannel.id, display_name:editor.name.trim(), base_url:editorChannel.base_url,
          compatibility_profile:editorChannel.compatibility_profile, wire_model_id:editor.model.trim(),
          ...(editor.context ? { context_tokens:Number(editor.context) } : {}),
          ...(editor.output ? { max_output_tokens:Number(editor.output) } : {}),
          thinking_mode:editor.thinking,
          ...(editorChannel.protocol !== 'anthropic' && editorChannel.protocol !== 'ollama' && editor.parameter !== 'thinking' ? { thinking_parameter:editor.parameter } : {}),
          limits:Object.fromEntries(Object.entries(editor.limits).filter(([,value]) => value.trim()).map(([key,value]) => [key,Number(value)])),
          ...(editor.metadata ? { metadata:editor.metadata } : {})
        } })
        setEditor(null)
        setStatus('')
      })
    }}>
      <label>{translate('模型名称')}<input autoFocus required value={editor.name} onChange={event=>setEditor({...editor,name:event.target.value})}/></label>
      <label>{translate('模型 ID')}<input required spellCheck={false} value={editor.model} onChange={event=>setEditor({...editor,model:event.target.value,metadata:modelMetadata()})}/></label>
      <div className="channel-identity">
        <label>{translate('上下文长度（Tokens）')}<input type="number" min="1" placeholder={translate('可留空')} value={editor.context} onChange={event=>setEditor({...editor,context:event.target.value,metadata:editor.metadata?{...editor.metadata,context_tokens:{source:'manual',fetched_at:null,manual_override:true}}:undefined})}/></label>
        <label>{translate('最大输出长度（Tokens）')}<input type="number" min="1" required={editorChannel.protocol==='anthropic'} placeholder={editorChannel.protocol==='anthropic'?translate('此协议要求填写输出上限'):translate('留空由服务决定')} value={editor.output} onChange={event=>setEditor({...editor,output:event.target.value,metadata:editor.metadata?{...editor.metadata,max_output_tokens:{source:'manual',fetched_at:null,manual_override:true}}:undefined})}/></label>
      </div>
      <ThinkingControl key={editor.id} protocol={editorChannel.protocol} value={editor.thinking} onChange={thinking=>setEditor({...editor,thinking})} />
      <details className="model-advanced" onInvalidCapture={event => { event.currentTarget.open = true }}>
        <summary>{translate('高级设置')}</summary>
        {editorChannel.protocol !== 'anthropic' && editorChannel.protocol !== 'ollama' && <fieldset className="model-choice">
          <legend>{translate('思考参数名')}</legend>
          <div>{(['thinking','reasoning_effort'] as const).map(parameter =>
            <button key={parameter} type="button" aria-pressed={editor.parameter === parameter} onClick={()=>setEditor({...editor,parameter})}>{parameter === 'thinking' ? 'thinking + reasoning_effort' : parameter}</button>)}</div>
        </fieldset>}
        {directoryProvider && <button type="button" disabled={busy || !editor.model.trim()} onClick={()=>void operation(async()=>{
        const result=await hostRequest<{candidate:{context_tokens?:number;max_output_tokens?:number}|null;fetched_at:string}>({type:'host.directory.lookup',base_url:editorChannel.base_url,provider_id:directoryProvider,wire_model_id:editor.model.trim(),refresh:true})
        setEditor(current=>{
          if (!current || current.model !== editor.model) return current
          const metadata=structuredClone(current.metadata??modelMetadata()),next={...current,metadata}
          for(const [field,key] of [['context_tokens','context'],['max_output_tokens','output']] as const){
            if(!current[key] && result.candidate?.[field]!==undefined){
              next[key]=String(result.candidate[field])
              metadata[field]={source:'models.dev',fetched_at:result.fetched_at,manual_override:false}
            }
          }
          metadata.provider_id=directoryProvider
          return next
        })
        setStatus(result.candidate?translate("已补充缺失的容量，保留已填写的值。"):translate("公开目录无精确匹配，参数保持不变。"))
      })}>{translate('从公开目录补充缺失容量')}</button>}
        {limitLabels().map(([key,label])=><label key={key}>{label}<input type="number" min="1" value={editor.limits[key]??''} onChange={event=>setEditor({...editor,limits:{...editor.limits,[key]:event.target.value}})} placeholder={translate('不限制')}/></label>)}
      </details>
      <footer>
        <button type="button" disabled={busy} onClick={()=>setEditor(null)}>{translate('取消')}</button>
        <button disabled={busy} className="primary">{translate('保存模型')}</button>
      </footer>
    </form>,()=>setEditor(null))}
    {catalogue && catalogueChannel && <ModelCatalogueDialog channelName={catalogueChannel.name} models={catalogue.data.models}
      addedIds={new Set(state.models.filter(model => model.channel_id === catalogueChannel.id).map(model => model.wire_model_id))}
      busy={busy} status={status} onCancel={() => void cancel()} onClose={() => setCatalogue(null)}
      onAdd={candidate => { addModel(catalogueChannel, undefined, candidate); setCatalogue(null) }} />}
  </div>
}
