import { createContext, useContext } from 'react'
import type { LearningResume } from '../../shared/learning-continuity'

export const SubmissionWorkspace = createContext<{ epoch: string; generation: string; beginLocate?(): (point: LearningResume) => Promise<boolean> }>({ epoch: '', generation: '' })
export const useSubmissionWorkspace = () => useContext(SubmissionWorkspace)
