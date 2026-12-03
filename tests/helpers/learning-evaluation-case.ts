import type { LearningCase } from '../holdout/learning-cases'

type LearningEvaluationTurn = LearningCase['turns'][number] & {
  svgForm?: { minFields: number; controls?: ('number' | 'checkbox')[] }
}

export type LearningEvaluationCase = Omit<LearningCase, 'turns'> & { turns: LearningEvaluationTurn[] }
