type InsertionFixture = { id: string; blocks: string[]; afterAnchor?: string; beforeAnchor?: string; afterHeading?: string; beforeHeading?: string; terms: string[] }
export function scoreInsertion(test: InsertionFixture, row: unknown): 'correct' | 'wrong' | 'not-inserted' | 'unsettled'
export function insertionMatches(test: InsertionFixture, text: string): boolean
