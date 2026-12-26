import type { MaterialExercise } from '../../shared/learning-presentation'
import type { Assessment, PracticeResponse } from '../../shared/learning-practice'

export function grade(body: MaterialExercise, response: PracticeResponse, now: number): Assessment {
  const choices = body.choices, index = body.correct_choice
  if (!choices || !('choice' in response) || index === undefined || !Number.isInteger(index) || !choices[index]?.trim() ||
    new Set(choices.map(choice => choice.trim())).size !== choices.length) return { result: 'unassessed' }
  return { result: response.choice === index ? 'correct' : 'incorrect', correct: choices[index], graded_at: now }
}
