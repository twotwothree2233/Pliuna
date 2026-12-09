export function scoreInsertion(test: { id: string; blocks: string[]; afterAnchor?: string; beforeAnchor?: string; terms: string[] }, row: unknown): 'correct' | 'wrong' | 'not-inserted' | 'unsettled'
