export function matchesInsertion(item: object, doc: object | undefined): boolean
type ReviewDecision = { verdict: 'corrected' | 'incorrect'; excerpt: string; reason: string }
export type ContentReview = ReviewDecision & { documentId: string; version: string }
export function deliveryFacts(item: object, row?: object, review?: ContentReview): {
  status: 'pass' | 'fail' | 'unsettled'; kind: string; delivery: 'delivered' | 'not-delivered' | 'unknown' | 'not-applicable'; passed: boolean;
  requiredEffect: boolean | null; stateMatches: boolean | null; contentMatches: boolean | null; unintended: boolean | null; duplicate: boolean | null;
  insertionPlacement?: import('./insertion-position-score.mjs').InsertionVerdict;
  replacementViolations?: { version?: string; reason: string; blockId?: string }[];
  contentReview?: { documentId: string; version: string; prompt?: string; oldClaim: string; previousText: string; text: string; review?: ReviewDecision };
  unresolved: string | null; programIssue: string | null; diagnostic: ReturnType<typeof import('./acceptance-evidence.mjs').classifyTurn>
  toolExecution: { attempted: number; succeeded: number; rejected: number; confirmedEffects: number } | null;
}
