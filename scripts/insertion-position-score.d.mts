type InsertionFixture = { id: string; blocks: string[]; afterAnchor?: string; beforeAnchor?: string; afterHeading?: string; beforeHeading?: string; terms: string[] }
export type InsertionVerdict = 'correct' | 'wrong' | 'not-inserted' | 'unsettled'
export function protectedFields(block: { kind?: string; title?: string; expand_label?: string; body?: { kind?: string; expand_label?: string } }): {
  kind: string; title: string | undefined; expand_label: string | undefined
}
export function insertionAssessment(test: InsertionFixture, row: unknown): { placement: InsertionVerdict; delivery: InsertionVerdict; unintended?: true }
export function scoreInsertion(test: InsertionFixture, row: unknown): InsertionVerdict
export function insertionMatches(test: InsertionFixture, text: string): boolean
