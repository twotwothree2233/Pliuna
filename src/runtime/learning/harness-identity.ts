import type { HarnessRun } from '../harness/kernel'

export const learningIdentity = { id: 'learning', version: 2 } as const

export function currentLearningRunSql(alias: string): string {
  return `${alias}.engine='harness' AND ${alias}.variant_id='${learningIdentity.id}' AND ${alias}.variant_version=${learningIdentity.version}`
}

export function isCurrentLearningRun(run: Pick<HarnessRun, 'engine' | 'variantId' | 'variantVersion'>): boolean {
  return run.engine === 'harness' && run.variantId === learningIdentity.id && run.variantVersion === learningIdentity.version
}
