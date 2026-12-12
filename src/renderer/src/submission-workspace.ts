import { createContext, useContext } from 'react'
import type { LearningResume } from '../../shared/learning-continuity'

export const SubmissionWorkspace = createContext<{ epoch: string; generation: string;
  beginLocate?(current: () => boolean): (point: LearningResume, review?: { plan_id: string; revision: number }) => Promise<boolean>
}>({ epoch: '', generation: '' })
export const useSubmissionWorkspace = () => useContext(SubmissionWorkspace)
