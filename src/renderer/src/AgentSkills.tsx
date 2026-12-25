import { useRef, useState } from 'react'
import { AgentDialog } from './Dialog'
import { WorkspaceIcon } from './WorkspaceIcon'
import { skillDetail, skillList, validateSkill, type AgentSkill } from './agent-skills'
import { importSkill } from './skill-import'
import { hostRequest } from './host-request'
import { translate } from './i18n'

export function AgentSkills({ custom, update, choose, close, generation, warning, monty }: {
  generation: string; warning?: string; monty: boolean
  custom: AgentSkill[]; update(skills: AgentSkill[]): void; choose(skill: AgentSkill): void; close(): void
}) {
  const file = useRef<HTMLInputElement>(null)
  const directory = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef<string | undefined>(undefined)
  const [draft, setDraft] = useState<AgentSkill>()
  const [original, setOriginal] = useState<AgentSkill>()
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const readonly = !!original && original.item?.source !== 'user'
  const matches = custom.filter(item => `${item.name} ${item.description}`.toLowerCase().includes(query.toLowerCase().trim()))
  const groups = { user: translate('我的技能'), method: translate('教学方法'), domain: translate('学习领域') }
  const stamp = () => ({ operation_id: crypto.randomUUID(), workspace_generation: generation })
  async function view(skill: AgentSkill) {
    if (busy || !skill.item) return
    setBusy(true); setError('')
    try {
      const detail = await skillDetail(skill.item)
      edit({ ...skill, description: detail.source === 'user' ? detail.description : skill.description, instructions: detail.instructions,
        ...(detail.package_id && { bundle: { id: detail.package_id, files: detail.files ?? [] } }) }, true)
    } catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }
  async function toggle(skill: AgentSkill) {
    if (busy || !skill.item) return
    setBusy(true); setError('')
    try {
      const { id, revision, enabled } = skill.item
      await hostRequest({ type: 'host.skills.set_enabled', ...stamp(), id, expected_revision: revision, enabled: !enabled })
      update(await skillList())
    } catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }
  function edit(skill?: AgentSkill, existing = false) {
    setError(''); setOriginal(existing ? skill : undefined); setDraft(skill)
  }
  async function load(input: HTMLInputElement, folder: boolean) {
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (!files.length || busy) return
    setBusy(true); setError('')
    try {
      const skill = await importSkill(files, folder)
      pending.current = skill.bundle?.id
      edit(skill)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  function back() {
    if (busy) return
    if (pending.current) void hostRequest({ type: 'host.skill.package', action: 'discard', id: pending.current }).catch(() => {})
    pending.current = undefined
    edit()
  }
  async function save(remove = false) {
    if (busy) return
    setBusy(true)
    try {
      const target = original?.item && { id: original.item.id, expected_revision: original.item.revision }
      if (remove && target) await hostRequest({ type: 'host.skills.delete', ...stamp(), ...target })
      else {
        const skill = validateSkill(draft)
        await hostRequest({ type: 'host.skills.save', ...stamp(), ...target, name: skill.name, description: skill.description,
          instructions: skill.instructions, ...(skill.bundle && { package_id: skill.bundle.id }) })
        pending.current = undefined
      }
      edit(); setQuery(''); update(await skillList())
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  return <AgentDialog title={translate('技能')} icon={<WorkspaceIcon name="sparkle" />} close={draft || busy ? back : close}>
    <div className="agent-skills">
      {draft ? <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (!readonly) save() }}>
        <label>{translate('技能名')}<input required readOnly={readonly} placeholder="deep-reading" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
        <label>{translate('技能描述')}<input required readOnly={readonly} value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
        <label>{translate('技能指令')}<textarea required readOnly={readonly} rows={draft.bundle ? 5 : 9} value={draft.instructions} onChange={event => setDraft({ ...draft, instructions: event.target.value })} /></label>
        {draft.bundle && <section className="skill-files">
          <b>{translate('技能包 · {0} 个文件', draft.bundle.files.length)}</b>
          <ul>{draft.bundle.files.map(path => <li key={path}><span>{path}</span>{/^scripts\/.+\.py$/.test(path) && <strong>Python</strong>}</li>)}</ul>
          {draft.bundle.files.some(path => path.startsWith('scripts/')) && <small>{monty ? translate('仅支持 scripts/ 下的 Monty Python 脚本。用 args 接收参数，用 result 或 print 输出。') : translate('Monty 不可用，仍可读取文件，但无法执行脚本。')}</small>}
        </section>}
        <div className="agent-dialog-actions">
          {original && !readonly && <button type="button" className="skill-remove" onClick={() => { if (confirm(translate('删除技能 /{0}？', original.name))) save(true) }}>{translate('删除')}</button>}
          <button type="button" onClick={back}>{translate('返回')}</button>
          {readonly ? <button type="button" className="primary" disabled={!draft.item?.enabled || !!draft.item.unavailable} onClick={() => choose(draft)}>{translate('使用技能')}</button> : <button disabled={busy} className="primary">{translate('保存')}</button>}
        </div>
      </form> : <>
        <div className="skill-toolbar">
          <input type="search" aria-label={translate('搜索技能')} placeholder={translate('搜索技能')} value={query} onChange={event => setQuery(event.target.value)} />
          <input type="file" hidden ref={file} accept=".md,.zip,.skill" onChange={event => void load(event.target, false)} />
          <input type="file" hidden ref={directory} {...{ webkitdirectory: '' }} onChange={event => void load(event.target, true)} />
          <button disabled={busy} title="SKILL.md · .zip · .skill" onClick={() => file.current?.click()}><WorkspaceIcon name="upload" />{busy ? translate('导入中…') : translate('导入文件')}</button>
          <button disabled={busy} onClick={() => directory.current?.click()}>{translate('文件夹')}</button>
          <button disabled={busy} className="primary" onClick={() => edit({ name: '', description: '', instructions: '' })}><WorkspaceIcon name="plus" />{translate('新建')}</button>
        </div>
        {!matches.length && <p className="agent-empty">{translate('没有匹配的技能')}</p>}
        {warning && <p role="alert">{warning}</p>}
        {Object.entries(groups).map(([source, label]) => {
          const rows = matches.filter(skill => skill.item?.source === source)
          return rows.length > 0 && <section key={source} aria-label={label}>
            <h4>{label}</h4>
            {rows.map(skill => <div className="skill-row" key={skill.item!.id}>
              <button className="skill-select" disabled={busy || !skill.item!.enabled || !!skill.item!.unavailable} onClick={() => choose(skill)}><b>/{skill.name}</b><small>{skill.description}</small></button>
              {skill.item!.unavailable ? <small>{translate('需渐进模式')}</small> : <button role="switch" aria-label={translate('启用技能 /{0}', skill.name)} aria-checked={skill.item!.enabled} disabled={busy} onClick={() => toggle(skill)} />}
              <button disabled={busy} aria-label={translate('查看技能 /{0}', skill.name)} onClick={() => view(skill)}><WorkspaceIcon name={source === 'user' ? 'edit' : 'doc'} /></button>
            </div>)}
          </section>
        })}
      </>}
      {error && <p role="alert">{error}</p>}
    </div>
  </AgentDialog>
}
