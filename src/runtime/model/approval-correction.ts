import type { InputDiagnostic } from '../../shared/input-diagnostic'
import type { ChatMessage } from './adapter'
import { correctionFeedback } from './result-input'

export function correctionMessage(diagnostic: InputDiagnostic): ChatMessage {
  return correctionFeedback(diagnostic, diagnostic.next_action.locked_decision
    ? 'Return exactly one bare JSON object with decision and reason. Preserve the locked decision; correct only the format.'
    : 'Reassess the same action without a suggested decision. Return exactly one bare JSON object with decision and reason. Do not use tools.')
}
