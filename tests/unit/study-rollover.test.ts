import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { RuntimeStore } from '../../src/runtime/store'
import type { HostCapabilities } from '../../src/shared/types'
import type { FlowSnapshot, FlowRateResult } from '../../src/shared/card-flow'
import type { Rating } from '../../src/shared/cards'
import { localDate } from '../../src/shared/study-home'

it('reconciles FSRS, mistakes, quotas, activity and first mastery across restart and local midnight', () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-rollover-'))
  let now = Date.parse('2026-01-04T15:59:30Z')
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  let store: RuntimeStore | undefined
  try {
    store = new RuntimeStore(root)
    const task = store.create('跨日复习').task
    const scope = { scope: 'global', timezone: 'Asia/Shanghai' }
    const date = localDate(scope.timezone)
    const key = () => {
      const host = store!.handle({ type: 'host.capabilities' }) as HostCapabilities
      return { expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() }
    }
    const dashboard = () => store!.handle({ type: 'host.learning.dashboard', ...scope, date: date(now) })
    const queue = () => store!.handle({ type: 'host.learning.review', action: 'queue', scope: 'global', mode: 'due' })
    const rate = (rating: Rating) => {
      const round = store!.handle({ type: 'host.learning.card_flow', action: 'open', ...key() }) as FlowSnapshot
      const card = round.current!
      const request = { type: 'host.learning.card_flow', action: 'rate', task_id: task.id, card_id: card.card_id, item_id: card.item_id,
        active_ranges: [], expected_flow_revision: round.flow_revision, expected_revision: card.revision, rating, elapsed_ms: 0, ...key() } as const
      const result = store!.handle(request) as FlowRateResult
      expect(store!.handle(request)).toEqual(result)
      return result.formal!
    }
    store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { timezone: scope.timezone, new_cards_policy: 'limit', new_cards_limit: 1 }, ...key() })
    for (const front of ['第一张', '第二张']) store.handle({ type: 'host.learning.card', action: 'create', task_id: task.id, front, back: '答案', ...key() })
    const forgotten = rate(1)
    expect(queue()).toMatchObject({ counts: { due: 0, new: 0 }, deferred_new: 1, today: 1 })
    store.close()
    now = forgotten.due_at
    store = new RuntimeStore(root)
    expect(dashboard()).toMatchObject({ minutes: 0, streak: 1, due: { cards: 1 }, accuracy: null, graded: [] })
    expect(store.handle({ type: 'host.learning.card_flow', action: 'status' })).toMatchObject({ counts: { fresh: 1, old: 0 }, learnable: 1 })
    expect(queue()).toMatchObject({ counts: { due: 1, new: 1 }, deferred_new: 0, today: 0 })
    expect(store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global' })).toMatchObject({ items: [{ count: 1, prompt: '第一张' }] })
    const firstEasy = rate(4)
    expect(firstEasy).toMatchObject({ mastered: false, due_at: now + 8 * 86400000 })
    expect(dashboard()).toMatchObject({ streak: 2, weekly_mastered: 0, due: { cards: 1 } })
    expect(store.handle({ type: 'host.learning.activity', ...scope, from_date: '2026-01-04', to_date: '2026-01-05' })).toMatchObject({
      days: [{ ratings: 1, attempts: 0 }, { ratings: 1, attempts: 0, mastered: 0 }] })
    now = firstEasy.due_at
    rate(3)
    expect(rate(4)).toMatchObject({ mastered: true })
    expect(dashboard()).toMatchObject({ weekly_mastered: 1, mastery_by_task: [{ task_id: task.id, title: task.title, count: 1 }] })
    now += 7 * 86400000
    expect(dashboard()).toMatchObject({ weekly_mastered: 0, previous_week_mastered: 1, mastery_by_task: [] })
  } finally {
    clock.mockRestore()
    store?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('replaces stale tickets after removal and resumes newly added cards', () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-round-'))
  const store = new RuntimeStore(root)
  try {
    const task_id = store.create('轮次恢复').task.id
    const host = store.handle({ type: 'host.capabilities' }) as HostCapabilities
    const key = () => ({ expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() })
    const create = (front: string) => store.handle({ type: 'host.learning.card', action: 'create', task_id, front, back: '答案', ...key() })
    const start = () => store.handle({ type: 'host.learning.card_flow', action: 'open', ...key() }) as FlowSnapshot
    create('第一张')
    create('第二张')
    const first = start()
    store.handle({ type: 'host.learning.card', action: 'remove', task_id, id: first.current!.card_id, expected_revision: first.current!.revision, ...key() })
    expect(start()).toMatchObject({ current: { card: { front: '第二张' } } })
    const local = start(), card = local.current!
    store.handle({ type: 'host.learning.card_flow', action: 'rate', task_id, card_id: card.card_id, item_id: card.item_id,
      active_ranges: [], expected_flow_revision: local.flow_revision, expected_revision: card.revision, rating: 4, elapsed_ms: 0, ...key() })
    expect(store.handle({ type: 'host.learning.card_flow', action: 'get' })).toMatchObject({ state: 'waiting', stats: { answers: 1 } })
    create('第三张')
    expect(store.handle({ type: 'host.learning.review', action: 'queue', scope: 'global', mode: 'due' })).toMatchObject({ round_id: null, today: 1 })
    const next = start()
    expect(next.current?.item_id).not.toBe(first.current?.item_id)
    expect(next.current?.card.front).toBe('第三张')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})
