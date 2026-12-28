import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { skillTriggers, type SkillTrigger } from '../../shared/skill-package'
import { validDescription } from '../../shared/skill-manifest'
import { WorkspaceIcon } from './WorkspaceIcon'
import { skillDetail, validateSkill, type AgentSkill, type SkillWrite, type useSkills } from './agent-skills'
import { importSkill } from './skill-import'
import { hostRequest } from './host-request'
import { translate } from './i18n'

export type SkillNavigation = { leave(): boolean }
type Catalog = ReturnType<typeof useSkills>
const blank: AgentSkill = { name: '', description: '', instructions: '' }
const triggerLabels = { manual: '仅手动', both: '手动和自动', auto: '仅自动' }

function Resources({ skill, monty }: { skill: AgentSkill; monty: boolean }) {
  const { manifest, bundle } = skill
  if (!manifest && !bundle) return null
  const scripts = bundle?.files.filter(path => path.startsWith('scripts/')) ?? []
  return <section className="skill-files">
    {manifest && <>
      <b>SKILL.md</b>
      <dl>{Object.entries(manifest).map(([field, value]) => <div key={field}>
        <dt>{field}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : value}</dd>
      </div>)}</dl>
      {(manifest.compatibility || manifest['allowed-tools']) && <p>{translate('环境要求未经验证。导入不会安装依赖或授予工具权限。')}</p>}
    </>}
    {bundle && <><b>{translate('技能包 · {0} 个文件', bundle.files.length)}</b>
      <ul>{bundle.files.map(path => <li key={path}><span>{path}</span>{path.startsWith('scripts/') && <strong>
        {/^scripts\/.+\.py$/.test(path) ? monty ? 'Monty Python' : translate('Python · 仅可读取') : translate('不支持执行')}
      </strong>}</li>)}</ul>
      {!!scripts.length && <small>{monty ? translate('仅支持 scripts/ 下的 Monty Python 脚本。用 args 接收参数，用 result 或 print 输出。') : translate('Monty 不可用，仍可读取文件，但无法执行脚本。')}</small>}
    </>}
  </section>
}

export function AgentSkills({ ref, catalog, generation, monty, locked, onBusy }: {
  ref: Ref<SkillNavigation>; catalog: Catalog; generation: string; monty: boolean; locked: boolean; onBusy(value: boolean): void
}) {
  const { skills, skillError, skillWarning, skillsLoaded, reloadSkills, skillsChanged, skillRetry: retry, setSkillRetry } = catalog
  const file = useRef<HTMLInputElement>(null), directory = useRef<HTMLInputElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const previous = useRef<{ scroll: number; focus?: string } | null>(null)
  const pending = useRef<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<AgentSkill | undefined>(retry?.draft)
  const [original, setOriginal] = useState<AgentSkill | undefined>(retry?.original)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [builtin, setBuiltin] = useState(false)
  const [accepted, setAccepted] = useState(retry?.accepted ?? false)
  const readonly = !!draft?.item && draft.item.source !== 'user'
  const importing = !original && !!draft?.manifest
  const mismatch = importing && draft?.bundle?.directory && draft.bundle.directory !== draft.manifest?.name
  const disabled = busy || locked || !!retry
  const dirty = importing || !!draft && JSON.stringify(draft) !== JSON.stringify(original ?? blank)
  const stamp = () => ({ operation_id: crypto.randomUUID(), workspace_generation: generation })
  function discard() {
    const id = pending.current
    pending.current = undefined
    if (id) void hostRequest({ type: 'host.skill.package', action: 'discard', id }).catch(() => {})
  }
  function leave() {
    if (busy) return false
    if (retry) return confirm(translate('保存结果未知，暂时离开？返回技能设置后可重试同一操作。刷新或关闭窗口将丢失待确认的操作。'))
    if (dirty && !confirm(translate('放弃未保存的技能更改？'))) return false
    discard()
    return true
  }
  useImperativeHandle(ref, () => ({ leave }))
  useEffect(() => { void reloadSkills(); return discard }, [reloadSkills])
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  useLayoutEffect(() => {
    const container = root.current?.closest('.settings-content')
    if (!container) return
    if (draft) {
      container.scrollTop = 0
      root.current?.querySelector<HTMLElement>('[data-editor-focus]')?.focus({ preventScroll: true })
    } else if (previous.current) {
      container.scrollTop = previous.current.scroll
      const controls = root.current?.querySelectorAll<HTMLElement>('[data-skill-focus]') ?? []
      const target = Array.from(controls).find(control => control.dataset.skillFocus === previous.current?.focus)
      ;(target ?? file.current?.parentElement?.querySelector('button'))?.focus({ preventScroll: true })
      previous.current = null
    }
  }, [!!draft])
  function begin(skill: AgentSkill) {
    previous.current = { scroll: root.current?.closest('.settings-content')?.scrollTop ?? 0, focus: skill.item?.id ?? 'new' }
    setError(''); setAccepted(false); setOriginal(skill.item ? skill : undefined); setDraft(skill)
  }
  function back() {
    if (leave()) { setError(''); setDraft(undefined); setOriginal(undefined) }
  }
  async function read(load: () => Promise<AgentSkill>) {
    if (disabled) return
    setBusy(true); setError('')
    try {
      const skill = await load()
      if (!skill.item) pending.current = skill.bundle?.id
      begin(skill)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  function view(skill: AgentSkill) {
    void read(async () => {
      const detail = await skillDetail(skill.item!)
      return { ...skill, description: detail.source === 'user' ? detail.description : skill.description, instructions: detail.instructions,
        manifest: detail.manifest, ...(detail.package_id && { bundle: { id: detail.package_id, files: detail.files ?? [] } }) }
    })
  }
  function load(input: HTMLInputElement, folder: boolean) {
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (files.length) void read(() => importSkill(files, folder))
  }
  async function commit(request: SkillWrite) {
    if (busy || locked) return
    setBusy(true); setError('')
    try {
      await hostRequest(request)
      setSkillRetry(undefined); pending.current = undefined
      await skillsChanged()
      if (request.type !== 'host.skills.set_enabled') {
        if (!request.id) { setBuiltin(false); setQuery(''); setFilter('all') }
        setDraft(undefined); setOriginal(undefined)
      }
    } catch (reason) {
      const failure = reason as { code?: string; requestDispatch?: string }
      if (failure.requestDispatch === 'unknown' || !failure.code || retry && failure.requestDispatch === 'not_dispatched') {
        pending.current = undefined
        setSkillRetry(retry ?? { request, draft, original, accepted })
      } else {
        if (retry) {
          setDraft(retry.draft); setOriginal(retry.original); setAccepted(retry.accepted)
          if (!retry.original) pending.current = retry.draft?.bundle?.id
          setSkillRetry(undefined)
        }
        if (failure.code === 'SKILL_REVISION_CONFLICT' || failure.code === 'SKILL_UNAVAILABLE') {
          setError(translate('技能已更改或不可用。请保留所需内容，返回列表查看最新版本后重新编辑。'))
          void reloadSkills()
        } else if (failure.code === 'STALE_WORKSPACE') setError(translate('工作区已变化，请刷新后重试。'))
        else setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally { setBusy(false) }
  }
  function save() {
    if (!draft || readonly || disabled || mismatch && !accepted) return
    try {
      const { name, description, instructions, bundle } = validateSkill(draft)
      if (description !== original?.description && !validDescription(description)) throw Error(translate('description 必须为 1–1024 个字符。'))
      if (skills.some(skill => skill.name === name && skill.item?.id !== original?.item?.id)) throw Error(translate('已有同名技能，请更换名称。'))
      const item = original?.item
      void commit({ type: 'host.skills.save', ...stamp(), ...(item && { id: item.id, expected_revision: item.revision }),
        name, description, instructions, trigger: draft.trigger ?? 'manual', display_name: draft.display_name?.trim() ?? '', ...(importing && { manifest: draft.manifest }), ...(bundle && { package_id: bundle.id }) })
    } catch (reason) { setError((reason as Error).message) }
  }
  const term = query.trim().replace(/^\//, '').toLowerCase()
  const groups = builtin ? [['method', '教学方法'], ['domain', '学习领域']] as const : [['user', '我的技能']] as const
  const candidates = skills.filter(skill => (skill.item?.source !== 'user') === builtin)
  const matches = candidates.filter(({ name, display_name, description, item }) => {
    const state = item?.unavailable ? 'unavailable' : item?.enabled ? 'enabled' : 'disabled'
    return (filter === 'all' || filter === state) && `${display_name ?? ''} ${name} ${description}`.toLowerCase().includes(term)
  })
  return <div ref={root} className="agent-skills">
    {draft ? <form onSubmit={event => { event.preventDefault(); save() }}>
      <button type="button" className="skill-back" disabled={busy || locked} onClick={back}>← {translate('返回技能列表')}</button>
      <h1>{importing ? translate('导入预览') : original ? original.display_name || `/${original.name}` : translate('新建技能')}</h1>
      {draft.item && <p>{translate(draft.item.source === 'user' ? '我的技能' : '内置技能')} · {translate('修订 {0}', draft.item.revision)}{draft.item.unavailable && ` · ${translate('需渐进模式')}`}</p>}
      <fieldset disabled={disabled}>
        <div className="skill-fields">
          {!readonly && <label>{translate('显示名称')}<input data-editor-focus maxLength={256} placeholder={translate('可选，默认使用命令名')} value={draft.display_name ?? ''} onChange={event => setDraft({ ...draft, display_name: event.target.value })} /></label>}
          <label>{translate('技能名')}<input data-editor-focus={readonly || undefined} required readOnly={readonly} placeholder="deep-reading" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
          {!readonly && <label>{translate('调用方式')}<select value={draft.trigger ?? 'manual'} onChange={event => setDraft({ ...draft, trigger: event.target.value as SkillTrigger })}>
            {skillTriggers.map(mode => <option key={mode} value={mode}>{translate(triggerLabels[mode])}</option>)}
          </select></label>}
        </div>
        {!readonly && <p>{translate(draft.trigger === 'auto' || draft.trigger === 'both'
          ? '模型会看到技能名和描述，匹配问题时才加载指令。请在描述中写明适用场景。手动选择优先。'
          : '在聊天中输入 / 选择技能。允许自动调用后，模型也可根据描述选择技能。')}</p>}
        <label>{translate('技能描述')}<textarea rows={2} required readOnly={readonly} value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
        <label>{translate('技能指令')}<textarea rows={draft.bundle ? 5 : 9} required readOnly={readonly} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
        {importing && !draft.instructions.trim() && <p>{translate('Pliuna 需要指令正文，请补充后再导入。')}</p>}
        {importing && skills.some(skill => skill.name === draft.name) && <p>{translate('已有同名技能，请更换名称。')}</p>}
        <Resources skill={draft} monty={monty} />
        {mismatch && <label className="checkbox-line"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />
          {translate('目录 {0} 与清单名 {1} 不一致。按旧包兼容方式导入', draft.bundle?.directory, draft.manifest?.name)}</label>}
        <div className="agent-dialog-actions">
          {original?.item && !readonly && <button type="button" className="skill-remove" onClick={() => {
            if (confirm(translate('删除技能 /{0}？', original.name))) void commit({ type: 'host.skills.delete', ...stamp(), id: original.item!.id, expected_revision: original.item!.revision })
          }}>{translate('删除')}</button>}
          <button type="button" onClick={back}>{translate(readonly ? '返回' : '取消')}</button>
          {!readonly && <button type="submit" className="primary" disabled={!!mismatch && !accepted}>{translate(importing ? '确认导入' : '保存')}</button>}
        </div>
      </fieldset>
    </form> : <>
      <div className="settings-page-heading"><h1>{translate('技能')}</h1>
        <div className="skill-actions">
          <input type="file" hidden ref={file} accept=".md,.zip,.skill" onChange={event => load(event.target, false)} />
          <input type="file" hidden ref={directory} {...{ webkitdirectory: '' }} onChange={event => load(event.target, true)} />
          <select aria-label={translate('导入技能')} disabled={disabled} value="" onChange={event => (event.target.value === 'folder' ? directory : file).current?.click()}>
            <option value="" disabled>{translate('导入技能')}</option><option value="file">SKILL.md · .zip · .skill</option><option value="folder">{translate('文件夹')}</option>
          </select>
          <button type="button" className="primary" data-skill-focus="new" disabled={disabled} onClick={() => begin(blank)}><WorkspaceIcon name="plus" />{translate('新建技能')}</button>
        </div>
      </div>
      <div className="skill-tabs">{[false, true].map(value => <button key={String(value)} aria-pressed={builtin === value}
        onClick={() => { setBuiltin(value); setFilter('all'); setQuery('') }}>{translate(value ? '内置技能' : '我的技能')}</button>)}</div>
      <div className="skill-toolbar">
        <input type="search" aria-label={translate('搜索技能')} placeholder={translate('搜索技能')} value={query} onChange={event => setQuery(event.target.value)} />
        <select aria-label={translate('技能状态')} value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="all">{translate('全部状态')}</option><option value="enabled">{translate('已启用')}</option>
          <option value="disabled">{translate('已停用')}</option><option value="unavailable">{translate('暂不可用')}</option>
        </select>
      </div>
      {skillWarning && <p role="alert">{skillWarning}</p>}
      {skillError ? <div role="alert">{skillError}<button onClick={() => void reloadSkills()}>{translate('重试')}</button></div>
        : !skillsLoaded ? <p role="status">{translate('正在加载技能…')}</p>
        : !candidates.length ? <p>{translate('还没有自定义技能。新建一个，或导入 SKILL.md 和技能包。')}</p>
        : !matches.length && <div><p>{translate('没有匹配的技能')}</p><button onClick={() => { setQuery(''); setFilter('all') }}>{translate('清空筛选')}</button></div>}
      {groups.map(([source, label]) => {
        const rows = matches.filter(skill => skill.item?.source === source)
        return rows.length > 0 && <section key={source} aria-label={translate(label)}>
          {builtin && <h2>{translate(label)}</h2>}
          {rows.map(skill => {
            const item = skill.item!
            return <div className="skill-row" key={item.id}>
              <button className="skill-select" data-skill-focus={item.id} disabled={disabled} onClick={() => view(skill)}>
                {skill.display_name && <strong>{skill.display_name}</strong>}<b>/{skill.name}</b><small>{skill.description}</small>
              </button>
              {item.source === 'user' && <small>{translate(triggerLabels[item.trigger ?? 'manual'])}</small>}
              {item.unavailable ? <small>{translate('需渐进模式')}</small> : <button className="pl-switch" role="switch" aria-label={translate('启用技能 /{0}', skill.name)} title={translate('启用技能 /{0}', skill.name)} aria-checked={item.enabled} disabled={disabled}
                onClick={() => void commit({ type: 'host.skills.set_enabled', ...stamp(), id: item.id, expected_revision: item.revision, enabled: !item.enabled })} />}
              <button disabled={disabled} aria-label={translate('查看技能 /{0}', skill.name)} onClick={() => view(skill)}><WorkspaceIcon name={builtin ? 'doc' : 'edit'} /></button>
            </div>
          })}
        </section>
      })}
    </>}
    {error && <p role="alert">{error}</p>}
    {retry && <div role="alert">{translate('保存结果未知，请重试同一操作以确认结果。')}
      <button disabled={busy || locked} onClick={() => void commit(retry.request)}>{translate('重试')}</button>
    </div>}
  </div>
}
