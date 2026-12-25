import type Database from 'better-sqlite3'
import type { FlowKind } from '../../shared/card-flow'

type Review = { card_id: string; kind: FlowKind; rating: number; first_seen: number }

export function reviewMetrics(events: Iterable<Review>) {
  const first = new Set<string>(), old = new Set<string>()
  let formal = 0, recalled = 0, firstRecalled = 0, reinforcement = 0, extra = 0, forgotten = 0
  for (const event of events) {
    if (event.rating === 1) forgotten++
    if (event.kind === 'reinforcement') reinforcement++
    else if (event.kind === 'extra') extra++
    else {
      formal++
      if (!event.first_seen) old.add(event.card_id)
      if (event.rating >= 3) {
        recalled++
        if (!first.has(event.card_id)) firstRecalled++
      }
      first.add(event.card_id)
    }
  }
  return { formal, formal_old: old.size, reinforcement, extra, forgotten,
    formal_recall: formal ? recalled / formal : null, first_recall: first.size ? firstRecalled / first.size : null }
}

export function taskReviewMetrics(db: Database.Database, task: string, from = 0, until = Number.MAX_SAFE_INTEGER, card?: string) {
  const rows = db.prepare(`SELECT rated.card_id,rated.kind,rated.rating,rated.first_seen FROM study_effective_ratings rated
    JOIN study_cards card ON card.id=rated.card_id WHERE card.task_id=? AND card.removed=0 AND rated.at>=? AND rated.at<?
    AND (? IS NULL OR rated.card_id=?) ORDER BY rated.at,rated.source DESC,rated.sequence`).iterate(task, from, until, card ?? null, card ?? null)
  return reviewMetrics(rows as Iterable<Review>)
}
