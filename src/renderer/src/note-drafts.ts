import { annotationColors, type Ink } from '../../shared/annotations'

type Draft = { text: string; color: Ink; revision: number; updatedAt: number }

export class NoteDrafts {
  private readonly prefix: string
  private readonly items = new Map<string, Draft>()
  private readonly persisted = new Map<string, string>()

  constructor(generation: string, task: string) {
    this.prefix = `pliuna:note-draft:v1:${JSON.stringify([generation, task])}:`
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(this.prefix)) continue
        const raw = localStorage.getItem(key)
        if (!raw) continue
        try {
          const draft = JSON.parse(raw)
          if (typeof draft?.text !== 'string' || !Object.hasOwn(annotationColors, draft.color) || !Number.isSafeInteger(draft.revision) || !Number.isSafeInteger(draft.updatedAt)) continue
          const id = key.slice(this.prefix.length)
          this.items.set(id, draft)
          this.persisted.set(id, raw)
        } catch { continue }
      }
    } catch { return }
  }

  get size() { return this.items.size }
  get(id: string) { return this.items.get(id) }
  get latest() { return Array.from(this.items).sort((first, second) => second[1].updatedAt - first[1].updatedAt)[0]?.[0] }

  save(id: string, value: Omit<Draft, 'updatedAt'>, dirty: boolean) {
    const previous = this.items.get(id)
    const draft = previous && previous.text === value.text && previous.color === value.color && previous.revision === value.revision
      ? previous : { ...value, updatedAt: Date.now() }
    this.items.set(id, draft)
    return this.write(id, dirty ? draft : undefined)
  }

  private write(id: string, draft?: Draft) {
    const key = this.prefix + id
    try {
      const previous = this.persisted.get(id) ?? null
      if (localStorage.getItem(key) !== previous) return false
      if (draft) {
        const raw = JSON.stringify(draft)
        if (raw !== previous) localStorage.setItem(key, raw)
        this.persisted.set(id, raw)
      } else if (previous !== null) {
        localStorage.removeItem(key)
        this.persisted.delete(id)
      }
      return true
    } catch { return false }
  }

  discard(id: string) {
    this.write(id)
    this.items.delete(id)
  }
}
