import { createContext, useContext } from 'react'
import type { LearningResume } from '../../shared/learning-continuity'
import type { PracticeReference } from '../../shared/learning-practice'

export const SubmissionWorkspace = createContext<{ epoch: string; generation: string; modelId?: string;
  configureModel?(): void
  practice?: PracticeReference[]
  agentThread?: string
  selectedSkill?: import('./agent-skills').AgentSkill
  selectSkill?(skill?: import('./agent-skills').AgentSkill): void
  practiceTarget?: 'quiz' | 'cards'
  setPracticeTarget?(target?: 'quiz' | 'cards'): void
  askPractice?(task: string, reference: PracticeReference): void
  clearPractice?(reference?: PracticeReference): void
  beginLocate?(current: () => boolean): (point: LearningResume, review?: { plan_id: string; revision: number }) => Promise<boolean>
}>({ epoch: '', generation: '' })
export const useSubmissionWorkspace = () => useContext(SubmissionWorkspace)
