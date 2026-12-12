export function classifyTurn(turn?: {
  fault?: string; usage?: { completion_tokens: number }; localCapacity?: unknown; callIssues?: object
  wire?: { finishes?: string[]; done?: boolean; http?: number; capacity?: { max_tokens?: number | null; max_completion_tokens?: number | null };
    usage?: { completion_tokens: number }; arguments?: { index: number; bytes: number; shape: string }[] }
}, rejected?: { error?: string | { code?: string }; code?: string }[]): {
  kind: string; basis: { finish: string[]; done: boolean | null; limit: number | null; output: number | null; arguments: unknown[]; fault: string | null; http: number | null };
  capacity?: unknown; parameterErrors?: unknown[]
}
