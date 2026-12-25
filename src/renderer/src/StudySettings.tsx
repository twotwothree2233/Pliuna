import { translate } from './i18n'
import { useEffect, useState } from 'react'
import type { StudyPreferences } from '../../shared/study-home'
import type { HostCapabilities } from '../../shared/types'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { reminderDeviceKey, reminderEnabled, requestReminder } from './review-reminder'

import { SettingRange, SettingRow } from './AppearanceSettings'

export function StudySettings({ host, busy, model = false }: { host: HostCapabilities; busy(value: boolean): void; model?: boolean }) {
  const [draft, setDraft] = useState<StudyPreferences>()
  const [notify, setNotify] = useState(false)
  const [message, setMessage] = useState(''), [error, setError] = useState('')
  const [reload, setReload] = useState(0), [saving, setSaving] = useState(false)
  useEffect(() => {
    let live = true
    setError(''); setMessage('')
    void hostRequest<StudyPreferences>({ type: 'host.learning.preferences', action: 'get' }).then(value => {
      if (live) { setDraft(value); setNotify(!!value.reminder_time && reminderEnabled(host.workspace_generation)) }
    }, reason => { if (live) setError(String(reason)) })
    return () => { live = false }
  }, [reload, host.workspace_generation])
  function patch(change: Partial<StudyPreferences>) { if (draft) setDraft({ ...draft, ...change }); setMessage('') }
  async function save(style?: StudyPreferences['verbosity']) {
    if (!draft || saving) return
    busy(true); setSaving(true); setError(''); setMessage('')
    const { revision, daily_minutes, new_cards_limit, timezone, reminder_time, auto_cards } = draft
    try {
      if (!style && notify) await requestReminder()
      const value = await studyWrite<StudyPreferences>({ type: 'host.learning.preferences', action: 'save', ...studyKey(host), expected_revision: revision,
        patch: style ? { verbosity: style } : { daily_minutes, new_cards_limit, timezone, reminder_time, auto_cards,
          ...(draft.new_cards_policy && { new_cards_policy: draft.new_cards_policy }) } })
      if (style) { setDraft(value); window.dispatchEvent(new Event('study-preferences-saved')); return }
      setDraft(value); setMessage(translate("学习偏好已保存"))
      try {
        localStorage.setItem(reminderDeviceKey(host.workspace_generation), notify ? 'yes' : 'no')
        window.dispatchEvent(new Event('study-preferences-saved'))
      } catch { if (notify) { setNotify(false); setError(translate("无法保存此设备的通知授权，提醒未启用。")) } }
    } catch (reason) { setError(String(reason)) }
    finally { busy(false); setSaving(false) }
  }
  const failure = error && <p role="alert">{error}<button onClick={() => setReload(value => value + 1)}>{translate('重新加载偏好')}</button></p>
  if (model) return <>{draft && <SettingRow title={translate('回答风格')}>
    <div className="setting-segment">{(['brief','normal','detailed'] as const).map(style => <button key={style} disabled={saving} aria-pressed={draft.verbosity === style} onClick={() => void save(style)}>{translate({ brief:'简洁', normal:'适中', detailed:'详细' }[style])}</button>)}</div>
  </SettingRow>}{failure}</>
  return <><h1>{translate('学习')}</h1>
    {draft && <form className="study-preferences" onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset disabled={saving}>
        <SettingRow title={translate('每日目标')} hint={<><input aria-label={translate('每日目标（分钟）')} type="number" required min={1} max={1440} value={draft.daily_minutes || ''} onChange={event => patch({ daily_minutes: Number(event.target.value) })} /> {translate('分钟')}</>}>
          <SettingRange name={translate('调整每日目标')} min={15} max={180} step={15} value={draft.daily_minutes} change={daily_minutes => patch({ daily_minutes })} />
        </SettingRow>
        {draft.new_cards_policy && <SettingRow title={translate('新卡安排')}>
          <div className="setting-segment">{(['unlimited','target','limit'] as const).map(policy => <button type="button" key={policy} aria-pressed={draft.new_cards_policy === policy}
            onClick={() => patch({ new_cards_policy: policy, new_cards_limit: policy === 'target' ? Math.max(1, draft.new_cards_limit) : draft.new_cards_limit })}>
            {translate({ unlimited: '无限制', target: '软目标', limit: '硬上限' }[policy])}</button>)}</div>
        </SettingRow>}
        {draft.new_cards_policy === 'target' ? <SettingRow title={translate('每日新卡目标')} hint={<><input aria-label={translate('每日新卡目标')} type="number" required min={1} max={1000} value={draft.new_cards_limit || ''} onChange={event => patch({ new_cards_limit: Number(event.target.value) })} /> {translate('张')}</>}>
          <SettingRange name={translate('每日新卡目标')} min={1} max={50} step={1} value={draft.new_cards_limit} change={new_cards_limit => patch({ new_cards_limit })} />
        </SettingRow> : draft.new_cards_policy !== 'unlimited' && <SettingRow title={translate('每日新卡上限')} hint={<span title={translate('按工作区时区每日重置，首次评分才计入。上限为 0 时仅安排旧卡。')}><input aria-label={translate('每日新卡片上限')} type="number" required min={0} max={1000} value={draft.new_cards_limit} onChange={event => patch({ new_cards_limit: Number(event.target.value) })} /> {translate('张')}</span>}>
          <SettingRange name={translate('调整新卡片上限')} min={0} max={50} step={5} value={draft.new_cards_limit} change={new_cards_limit => patch({ new_cards_limit })} />
        </SettingRow>}
        <SettingRow title={translate('复习提醒')} hint={typeof Notification === 'undefined' ? translate('当前环境不支持系统通知。') : translate('仅在应用运行时，按统计时区每天提醒一次。有到期卡或可学新卡才通知。')}>
          <div className="setting-actions">
            <input type="time" aria-label={translate('复习提醒时间')} required disabled={!notify} value={draft.reminder_time ?? '21:00'} onChange={event => patch({ reminder_time: event.target.value })} />
            <input aria-label={translate('复习提醒')} type="checkbox" checked={notify} disabled={typeof Notification === 'undefined' && !notify} onChange={event => { setNotify(event.target.checked); patch({ reminder_time: event.target.checked ? draft.reminder_time || '21:00' : null }) }} />
          </div>
        </SettingRow>
        <SettingRow title={translate('自动生成卡片')} hint={translate('完成文字小节后将本节内容发送给所选模型，生成 3 张草案。预览并通过审批才会加入卡片库。')}>
          <input aria-label={translate('自动生成卡片')} type="checkbox" checked={draft.auto_cards} onChange={event => patch({ auto_cards: event.target.checked })} />
        </SettingRow>
        <SettingRow title={translate('统计时区')} hint={translate('按所选时区重新统计学习日。计划保留创建时的日期和时区。')}>
          <select aria-label={translate('统计时区')} value={draft.timezone} onChange={event => patch({ timezone: event.target.value })}>
          {[...new Set([draft.timezone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].map(zone => <option key={zone}>{zone}</option>)}
          </select>
        </SettingRow>
        <button className="primary" type="submit">{translate("保存学习偏好")}</button>
      </fieldset>
    </form>}
    {message && <p role="status">{message}</p>}{failure}
  </>
}
