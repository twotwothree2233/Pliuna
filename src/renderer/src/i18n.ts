import { useSyncExternalStore } from 'react'
import english from './en.json'
import { readShellPreferences, type ShellPreferences } from './shell-preferences'

type Language = ShellPreferences['language']
const listeners = new Set<() => void>()
let current: Language = 'zh-CN'
if (typeof document !== 'undefined') {
  try { current = readShellPreferences(localStorage).language } catch {}
  document.documentElement.lang = current
}

export function language() { return current }

export function initialLanguage(): Language {
  if (window.pliuna?.transport === 'web') {
    const saved = document.cookie.match(/(?:^|;\s*)pliuna-language=(en|zh-CN)(?:;|$)/)?.[1]
    if (saved === 'en' || saved === 'zh-CN') return saved
  }
  return current
}

export function setLanguage(next: Language) {
  if (typeof window !== 'undefined') {
    if (window.pliuna?.transport === 'web') {
      document.cookie = `pliuna-language=${next}; Path=/; SameSite=Strict; Max-Age=31536000`
    } else window.pliuna?.setLanguage?.(next)
  }
  if (current === next) return
  current = next
  if (typeof document !== 'undefined') document.documentElement.lang = next
  listeners.forEach(notify => notify())
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, language, language)
}

export function translate(source: string, ...values: unknown[]): string {
  const message = current === 'en' && Object.hasOwn(english, source) ? english[source as keyof typeof english] : source
  return values.length ? message.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])) : message
}
