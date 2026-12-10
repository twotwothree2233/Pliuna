import { createContext, useContext } from 'react'

export const SubmissionWorkspace = createContext({ epoch: '', generation: '' })
export const useSubmissionWorkspace = () => useContext(SubmissionWorkspace)
