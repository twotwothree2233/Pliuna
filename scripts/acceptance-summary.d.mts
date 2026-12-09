export const arms: ['baseline', 'candidate']
export function acceptanceBatch(batch: unknown, model: string, expectedProtocol: string | undefined, cases: object[]): { cohort: string; issue?: string }
type Arm = 'baseline' | 'candidate'
type Fact = ReturnType<typeof import('./turn-outcome-facts.mjs').deliveryFacts>
type Metrics = {
  planned: number; delivery: Record<Fact['delivery'] | 'unintended' | 'duplicates', number>;
  adherence: { pass: number; fail: number; decided: number; rate: number | null };
  unsettled: { total: number; reasons: Record<string, number> }; reportedResults?: Record<string, number>
}
export function acceptancePair(input: { item: object; baseline: ReturnType<typeof acceptanceBatch>; candidate: ReturnType<typeof acceptanceBatch>; framework?: object;
  contentReviews?: Partial<Record<Arm, import('./turn-outcome-facts.mjs').ContentReview>> }): {
  comparable: boolean; reasons: { version?: string; reason: string; detail?: string }[]; facts: Record<Arm, Fact>
}
export function summarizeAcceptance(rows: ReturnType<typeof acceptancePair>[]): {
  arms: Record<Arm, Metrics>; diagnostics: Record<Arm, Metrics>; historical: Record<Arm, Metrics>;
  paired: Record<'total' | 'comparable' | 'unpaired' | 'bothPass' | 'improved' | 'regressed' | 'bothFail', number> & { unpairedReasons: Record<string, number> }
}
