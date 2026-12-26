import { expect, it } from 'vitest'
import { grade } from '../../src/runtime/learning/assessment'
import type { MaterialExercise } from '../../src/shared/learning-presentation'

const body: MaterialExercise = { kind: 'exercise', label: 'quiz', question: '选择一个', choices: ['一', '二'], solution: '二', rubric: '选二' }
it('never infers an answer from private prose or ambiguous labels', () => {
  expect(grade(body, { choice: 0 }, 10)).toEqual({ result: 'unassessed' })
  expect(grade({ ...body, correct_choice: 2 }, { choice: 0 }, 10)).toEqual({ result: 'unassessed' })
  expect(grade({ ...body, correct_choice: 1, choices: ['a', 'a '] }, { choice: 0 }, 10)).toEqual({ result: 'unassessed' })
  expect(grade({ ...body, correct_choice: 1 }, { text: '二' }, 10)).toEqual({ result: 'unassessed' })
})
it('grades only the frozen zero-based index', () => {
  const question = { ...body, correct_choice: 1 }
  expect(grade(question, { choice: 1 }, 10)).toEqual({ result: 'correct', graded_at: 10, correct: '二' })
  expect(grade(question, { choice: 0 }, 10)).toEqual({ result: 'incorrect', graded_at: 10, correct: '二' })
})
