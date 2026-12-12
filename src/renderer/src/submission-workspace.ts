import { createContext, useContext } from 'react'
import type { LearningResume } from '../../shared/learning-continuity'

export const SubmissionWorkspace = createContext<{ epoch: string; generation: string; locateResume?(point: LearningResume): Promise<void> }>({ epoch: '', generation: '' })
export const useSubmissionWorkspace = () => useContext(SubmissionWorkspace)
