import { translate } from './i18n'
import type { FlowStatus } from '../../shared/card-flow'
import type { StudyPreferences } from '../../shared/study-home'
import { hostRequest } from './host-request'

export function reminderDeviceKey(generation: string) { return `pliuna:reminder:${generation}:enabled` }

export function reminderEnabled(generation: string) {
  try { return localStorage.getItem(reminderDeviceKey(generation)) === 'yes' }
  catch { return false }
}

export async function requestReminder() {
  if (typeof Notification === 'undefined') throw Error(translate("当前环境不支持系统通知。"))
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
  if (permission !== 'granted') throw Error(translate("请在系统或浏览器设置中允许通知，或关闭提醒后保存。手动复习不受影响。"))
}

export function reminderDay(now: Date, timezone: string, time: string) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return `${fields.hour}:${fields.minute}` >= time ? `${fields.year}-${fields.month}-${fields.day}` : null
}

export function reviewNotifier(generation: string, open: () => void) {
  let active = true, current: Notification | undefined, sequence = 0
  const allowed = () => active && reminderEnabled(generation) && typeof Notification !== 'undefined' && Notification.permission === 'granted'
  const key = `pliuna:reminder:${generation}`
  return {
    close() { active = false; current?.close() },
    async check({ counts }: Pick<FlowStatus, 'counts'>) {
      const check = ++sequence
      if (!allowed() || !counts.old && !counts.fresh) { current?.close(); return }
      const prefs = await hostRequest<StudyPreferences>({ type: 'host.learning.preferences', action: 'get' })
      if (sequence !== check || !allowed()) return
      if (!prefs.reminder_time) { current?.close(); return }
      const day = reminderDay(new Date(), prefs.timezone, prefs.reminder_time)
      if (!day) return
      const notify = () => {
        if (!allowed() || sequence !== check || localStorage.getItem(key) === day) return
        const notice = new Notification(translate("Pliuna · 复习提醒"), { body: translate("到期 {0} 张，新卡 {1} 张。点击学习闪卡。", counts.old, counts.fresh), tag: key })
        current = notice
        localStorage.setItem(key, day)
        notice.onclick = () => {
          if (allowed() && current === notice) { window.focus(); open() }
          notice.close()
        }
      }
      if (navigator.locks) await navigator.locks.request(key, notify)
      else notify()
    }
  }
}
