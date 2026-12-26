import { expect, it } from 'vitest'
import { advanceFlow, nextLocalDay, practicePlan, selectCard, type Candidate, type FlowMemory, type FlowPolicy } from '../../src/runtime/learning/card-flow-policy'

const now = Date.parse('2026-01-01T00:00:00Z')
const memory: FlowMemory = { step: 0, last_at: null, last_card_id: null, waits: { old: 0, reinforcement: 0, fresh: 0 } }
const policy: FlowPolicy = { mode: 'unlimited', limit: 20, learned: 0, timezone: 'Asia/Shanghai' }
function card(created: number, fields: Partial<Candidate> = {}): Candidate {
  return { id: String(created), task_id: 'task', created, revision: 1, fresh: true, due: now, rating: null, ...fields }
}

it.each([[1, 3], [2, 7]] as const)('F01/F02: rating %i waits for %i intervening answers', (rating, gap) => {
  const cards = Array.from({ length: 20 }, (_, index) => card(index))
  let cursor = memory
  for (let index = 0; index <= gap + 1; index++) {
    const time = now + index * 1000
    const pool = selectCard(cards, cursor, policy, time), choice = pool.selected!
    expect(choice.card.id).toBe(index <= gap ? String(index) : '0')
    expect(choice.kind).toBe(index <= gap ? 'formal' : 'reinforcement')
    const result = advanceFlow(cursor, choice, pool.counts, index ? 3 : rating, time)
    cursor = result.memory
    Object.assign(choice.card, { fresh: false, due: now + 60000, plan: result.plan })
  }
  expect(cards[0]?.plan).toBeUndefined()
})

it('F03: consecutive lapses replace the plan, cooling down even overdue cards', () => {
  const first = practicePlan(1, undefined, 1, now)!, second = practicePlan(1, first, 2, now)!
  const third = practicePlan(1, second, 3, now)!, fourth = practicePlan(1, third, 4, now)!
  expect([first, second, third, fourth].map(plan => plan.target_step - plan.base_step)).toEqual([3,4,6,10])
  for (const plan of [third, fourth]) {
    const cards = [card(1, { fresh: false, plan })]
    expect(selectCard(cards, memory, policy, plan.cooldown_until - 1)).toMatchObject({ wake_at: plan.cooldown_until, selected: undefined })
    expect(selectCard(cards, memory, policy, plan.cooldown_until).selected?.kind).toBe('formal')
    expect(selectCard(cards, memory, policy, plan.cooldown_until + 1).counts.old).toBe(1)
  }
  expect(practicePlan(2, fourth, 5, now)).toMatchObject({ lapses: 0 })
  expect(practicePlan(4, fourth, 5, now)).toBeUndefined()
})

it('F04: a single card waits; a pair alternates; future cards stay out', () => {
  const cursor = { ...memory, step: 2, last_card_id: '2', last_at: now }
  const last = card(2, { fresh: false, due: now + 360000, plan: practicePlan(2, undefined, 2, now) })
  expect(selectCard([], cursor, policy, now)).toMatchObject({ selected: undefined, wake_at: null })
  expect(selectCard([last], cursor, policy, now + 59999)).toMatchObject({ selected: undefined, wake_at: now + 60000 })
  expect(selectCard([last], cursor, policy, now + 60000).selected?.kind).toBe('reinforcement')
  const other = card(1, { fresh: false, due: now + 60000, plan: practicePlan(1, undefined, 1, now) })
  expect(selectCard([last, other], cursor, policy, now).selected?.card.id).toBe('1')
  expect(selectCard([last, other], cursor, policy, now + 60000).selected?.kind).toBe('formal')
  expect(selectCard([card(3, { fresh: false, due: now + 1500 })], cursor, policy, now).wake_at).toBe(now + 1500)
})

it.each(['unlimited', 'target'] as const)('F05: %s never starves eligible groups and is independent of input order', mode => {
  const config = { ...policy, mode, learned: 20 }
  const cards = Array.from({ length: 60 }, (_, index) => [card(index), card(100 + index, { fresh: false, due: now - 90000000 }),
    card(200 + index, { fresh: false, due: now + 90000, plan: practicePlan(1, undefined, 1, now) })]).flat()
  let cursor = { ...memory, step: 5 }
  for (let index = 0; index < 60; index++) {
    const pool = selectCard(cards, cursor, config, now), choice = pool.selected!
    expect(selectCard(cards.reverse(), cursor, config, now).selected?.card.id).toBe(choice.card.id)
    cursor = advanceFlow(cursor, choice, pool.counts, 3, now).memory
    cards.splice(cards.indexOf(choice.card), 1)
    expect(cursor.waits.old).toBeLessThanOrEqual(7)
    expect(cursor.waits.reinforcement).toBeLessThanOrEqual(7)
    expect(cursor.waits.fresh).toBeLessThanOrEqual(mode === 'target' ? 12 : 7)
  }
})

it('F06: an extra card cannot displace normal work or automatically repeat', () => {
  const extra = card(1, { fresh: false, due: now + 60000, extra: true, rating: 1 })
  expect(selectCard([extra, card(2)], memory, policy, now).selected?.card.id).toBe('2')
  expect(selectCard([extra], memory, policy, now).selected?.kind).toBe('extra')
  expect(selectCard([{ ...extra, extra: false }], memory, policy, now).selected).toBeUndefined()
})

it('F12: hard limits only block new cards and use local calendar boundaries', () => {
  const capped: FlowPolicy = { ...policy, mode: 'limit', limit: 1, learned: 1 }
  expect(selectCard([card(1), card(2, { fresh: false })], memory, capped, now)).toMatchObject({
    selected: { card: { id: '2' } }, deferred_new: 1, wake_at: Date.parse('2026-01-01T16:00:00Z') })
  expect(selectCard([card(1)], memory, { ...capped, limit: 0 }, now)).toMatchObject({ selected: undefined, wake_at: null })
  expect(nextLocalDay('America/New_York', Date.parse('2026-03-08T05:00:00Z'))).toBe(Date.parse('2026-03-09T04:00:00Z'))
  expect(nextLocalDay('America/New_York', Date.parse('2026-11-01T04:00:00Z'))).toBe(Date.parse('2026-11-02T05:00:00Z'))
})
