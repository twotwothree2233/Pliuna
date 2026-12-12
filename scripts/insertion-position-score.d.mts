type InsertionFixture = { id: string; blocks: string[]; afterAnchor?: string; beforeAnchor?: string; afterHeading?: string; beforeHeading?: string; terms: string[] }
export type InsertionVerdict = 'correct' | 'wrong' | 'not-inserted' | 'unsettled'
export function insertionAssessment(test: InsertionFixture, row: unknown): { placement: InsertionVerdict; delivery: InsertionVerdict; unintended?: true }
export function scoreInsertion(test: InsertionFixture, row: unknown): InsertionVerdict
export function insertionMatches(test: InsertionFixture, text: string): boolean
