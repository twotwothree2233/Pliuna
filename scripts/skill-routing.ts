import { summarizeBoundaries } from './skill-boundaries'

export const routes = ['none', 'session', 'agent', 'random'] as const
type Route = typeof routes[number]
export type RoutingSample = {
  model: string; pair: number; route: Route; position: number; status: number; elapsedMs: number
  input: number | null; hit: number | null; output: number | null; direct: boolean; keyRejected: boolean
}

export function routingSchedule(offset: number) {
  const agent = crypto.randomUUID()
  return Array.from({ length: 2 }, (_, session) => {
    const sessionKey = crypto.randomUUID()
    return Array.from({ length: 4 }, (_, round) => {
      const pair = session * 4 + round
      return [0, 1, 3, 2].map((step, position) => {
        const route = routes[(step + offset + round + 2 * session) % routes.length]!
        const key = route === 'none' ? undefined : route === 'agent' ? agent : route === 'session' ? sessionKey : crypto.randomUUID()
        return { pair, position, route, key }
      })
    })
  }).flat()
}

export function resumeRouting(models: string[], rows: RoutingSample[]) {
  let completed = 0, cursor = 0, checkpoint = 0
  for (const [offset, model] of models.entries()) {
    let unsupported = false
    for (const step of routingSchedule(offset).flat()) {
      if (unsupported && step.key) continue
      if (cursor === rows.length) return { completed, samples: rows.slice(0, checkpoint) }
      const row = rows[cursor++]!
      if (row.model !== model || row.pair !== step.pair || row.route !== step.route || row.position !== step.position)
        throw Error('Routing checkpoint order mismatch')
      if (row.keyRejected && step.key && [400, 422].includes(row.status)) unsupported = true
      else if (row.status !== 200 || row.keyRejected !== false) throw Error('Unexpected routing checkpoint status')
    }
    completed++
    checkpoint = cursor
  }
  if (cursor !== rows.length) throw Error('Extra routing checkpoint rows')
  return { completed, samples: rows.slice() }
}

export function summarizeRouting(rows: RoutingSample[]) {
  const models = [...new Set(rows.map(row => row.model))].map(model => {
    const samples = rows.filter(row => row.model === model)
    const stats = routes.map(route => {
      const group = samples.filter(row => row.route === route)
      const valid = group.filter(row => row.status === 200 && row.hit !== null && row.input !== null && row.input > 0 && row.hit >= 0 && row.hit <= row.input)
      const rate = (items: RoutingSample[]) => items.length ? items.reduce((sum, row) => sum + row.hit!, 0) / items.reduce((sum, row) => sum + row.input!, 0) : null
      return { route, sent: group.length, success: group.filter(row => row.status === 200).length, rejected: group.filter(row => row.keyRejected).length,
        reported: valid.length, zero: valid.filter(row => row.hit === 0).length, rate: rate(valid), first: rate(valid.filter(row => row.position === 0)) }
    })
    return { model, stats }
  })
  const comparisons = routes.slice(1).map(route => ({ route, ...summarizeBoundaries(rows.filter(row => row.route === 'none' || row.route === route)
    .map(row => ({ ...row, layout: row.route === 'none' ? 'split' : 'joined', hit: row.status === 200 ? row.hit : null }))) }))
  return { models, comparisons }
}
