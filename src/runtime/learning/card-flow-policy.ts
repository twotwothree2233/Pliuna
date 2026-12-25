import type { FlowKind, NewCardPolicy } from '../../shared/card-flow'
import type { Rating } from '../../shared/cards'
import { localDate } from '../../shared/study-home'

export const policyVersion = 1
const minute = 60000
const groups = ['old', 'reinforcement', 'fresh'] as const
type Group = typeof groups[number]
type Waits = Record<Group, number>
export type PracticePlan = {
  rating: 1 | 2; lapses: number; base_step: number; target_step: number; fallback_at: number; cooldown_until: number
}
export type Candidate = {
  id: string; revision: number; task_id: string; created: number; fresh: boolean; due: number
  rating: Rating | null; plan?: PracticePlan; extra?: boolean
}
export type FlowMemory = { step: number; last_card_id: string | null; last_at: number | null; waits: Waits }
export type FlowPolicy = { mode: NewCardPolicy; limit: number; learned: number; timezone: string }
export type Choice = { card: Candidate; kind: FlowKind; priority: number; group: Group }

export function practicePlan(rating: Rating, previous: PracticePlan | undefined, step: number, now: number): PracticePlan | undefined {
  if (rating === 3 || rating === 4) return undefined
  const lapses = rating === 1 ? (previous?.lapses ?? 0) + 1 : 0
  const [gap, fallback, cooldown] = ([
    [7, 6, 0], [3, 1, 0], [4, 2, 0], [6, 5, 1], [10, 10, 5]
  ] as const)[Math.min(lapses, 4)]!
  return { rating, lapses, base_step: step, target_step: step + gap, fallback_at: now + fallback * minute, cooldown_until: now + cooldown * minute }
}

export function nextLocalDay(timezone: string, now: number) {
  const dateOf = localDate(timezone), today = dateOf(now)
  let low = now, high = now + 48 * 60 * minute
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (dateOf(middle) === today) low = middle
    else high = middle
  }
  return high
}

function compare(left: Choice, right: Choice) {
  return left.priority - right.priority || (left.card.plan?.target_step ?? Infinity) - (right.card.plan?.target_step ?? Infinity)
    || left.card.due - right.card.due || left.card.created - right.card.created || left.card.id.localeCompare(right.card.id)
}

export function eligibleChoice(card: Candidate, now: number): Choice {
  const formal = card.fresh || card.due <= now
  const group = card.fresh ? 'fresh' : formal ? 'old' : 'reinforcement'
  const priority = card.plan?.rating === 1 ? 0 : !card.fresh && card.due <= now - 1440 * minute ? 1 : card.plan ? 2 : card.fresh ? 4 : 3
  return { card, group, priority, kind: formal ? 'formal' : 'reinforcement' }
}

export function selectCard(cards: Candidate[], memory: FlowMemory, policy: FlowPolicy, now: number, currentId?: string) {
  let counted = false
  const counts: Waits = { old: 0, reinforcement: 0, fresh: 0 }
  const best: Partial<Record<Group, Choice>> = {}
  const available = policy.mode === 'limit' ? Math.max(0, policy.limit - policy.learned) : Infinity
  let wake = Infinity, relaxed: Choice | undefined, extra: Choice | undefined, repeat: Choice | undefined
  for (const card of cards) {
    const plan = card.plan, last = memory.last_card_id === card.id
    const cooldown = plan?.cooldown_until ?? 0
    const earliest = Math.max(cooldown, last ? (memory.last_at ?? now) + minute : 0)
    const readyAt = plan && (memory.step >= plan.target_step || last && plan.lapses < 3) ? 0 : Math.min(card.due, plan?.fallback_at ?? Infinity)
    const choice = eligibleChoice(card, now)
    if (card.fresh) {
      counts.fresh++
      if (!available) continue
    } else if (Math.max(readyAt, earliest) > now) {
      wake = Math.min(wake, Math.max(readyAt, earliest))
      if (cooldown <= now && !last && plan && memory.step > plan.base_step) {
        if (!relaxed || plan.base_step < relaxed.card.plan!.base_step || plan.base_step === relaxed.card.plan!.base_step && compare(choice, relaxed) < 0) relaxed = choice
      } else if (card.extra && !plan && cooldown <= now) {
        const option: Choice = { ...choice, kind: 'extra', priority: card.rating ?? 4 }
        if (!extra || compare(option, extra) < 0) extra = option
      }
      continue
    } else if (last) {
      repeat = choice
      continue
    } else counts[choice.group]++
    if (card.id === currentId) counted = true
    const prior = best[choice.group]
    if (!prior || compare(choice, prior) < 0) best[choice.group] = choice
  }
  const deferred_new = Math.max(0, counts.fresh - available)
  counts.fresh -= deferred_new
  if (deferred_new && policy.limit > 0) wake = Math.min(wake, nextLocalDay(policy.timezone, now))
  let selected: Choice | undefined, longest = -1
  for (const group of groups) {
    const choice = best[group]
    if (!choice) continue
    const threshold = group === 'fresh' && policy.mode === 'target' && policy.learned >= policy.limit ? 10 : 5
    const waited = memory.waits[group] >= threshold ? memory.waits[group] : -1
    if (!selected || waited > longest || waited === -1 && longest === -1 && compare(choice, selected) < 0) {
      selected = choice; longest = waited
    }
  }
  if (!selected) {
    selected = relaxed ?? repeat ?? extra
    if (selected && selected.kind !== 'extra') counts[selected.group]++
  }
  const learnable = counts.old + counts.fresh + counts.reinforcement + Number(!!currentId && !counted && (selected?.kind === 'extra' || selected?.card.id !== currentId))
  return { selected, counts, learnable, deferred_new, wake_at: Number.isFinite(wake) ? wake : null }
}

export function advanceFlow(memory: FlowMemory, choice: Choice, counts: Waits, rating: Rating, now: number, automatic = true) {
  const waits = { ...memory.waits }, step = memory.step + 1
  if (automatic && choice.kind !== 'extra') {
    for (const group of groups) waits[group] = !counts[group] || choice.group === group ? 0 : waits[group] + 1
  }
  return {
    memory: { step, last_card_id: choice.card.id, last_at: now, waits },
    plan: practicePlan(rating, choice.card.plan, step, now)
  }
}
