import { summarizeRouting, type RoutingSample } from './skill-routing'

const topics = [
  ['行向量', '列向量', '零向量'], ['上三角矩阵', '下三角矩阵', '对角矩阵'], ['行空间', '列空间', '零空间'],
  ['向量内积', '向量范数', '向量投影'], ['矩阵加法', '矩阵乘法', '矩阵数乘'], ['线性映射的核', '线性映射的像', '线性映射的秩'],
]

export type IndependentSample = RoutingSample & { wave: number; topic: number; startedMs: number; firstTextMs: number | null }

export function independentSchedule(seed: number) {
  const agent = crypto.randomUUID()
  const strategies = ['none', 'session', 'agent'] as const
  return [0, 1].map(wave => {
    const session = crypto.randomUUID()
    return [0, 1, 2].flatMap(round => {
      const pair = wave * 3 + round
      return [0, 1, 2].map(position => {
        const route = strategies[(seed + round + (wave ? 2 - position : position)) % 3]!
        const topic = (position + round * (wave ? 1 : 2) + wave) % 3
        const key = route === 'none' ? undefined : route === 'agent' ? agent : session
        return { wave, pair, position, topic, route, key, subject: topics[pair]![topic]! }
      })
    })
  })
}

function median(values: number[]) {
  if (!values.length) return null
  values.sort((left, right) => left - right)
  return (values[Math.floor(values.length / 2)]! + values[Math.floor((values.length - 1) / 2)]!) / 2
}

export function summarizeIndependent(rows: IndependentSample[]) {
  const { models, comparisons } = summarizeRouting(rows)
  const results = models.map(({ model, stats }) => ({ model, stats: stats.filter(item => item.route !== 'random').map(item => {
    const samples = rows.filter(row => row.model === model && row.route === item.route)
    const visible = samples.flatMap(row => row.firstTextMs === null ? [] : [row.firstTextMs])
    return { ...item, direct: samples.filter(row => row.direct).length, visible: visible.length,
      medianFirstTextMs: median(visible), medianElapsedMs: median(samples.map(row => row.elapsedMs)) }
  }) }))
  const waves = [0, 1].map(wave => summarizeRouting(rows.filter(row => row.wave === wave)).models)
  const macro = (['none', 'session', 'agent'] as const).map(route => {
    const stats = results.map(model => model.stats.find(item => item.route === route)!)
    const mean = (values: (number | null)[]) => {
      const valid = values.filter((value): value is number => value !== null)
      return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null
    }
    return { route, sent: stats.reduce((sum, item) => sum + item.sent, 0), direct: stats.reduce((sum, item) => sum + item.direct, 0),
      meanMedianFirstTextMs: mean(stats.map(item => item.medianFirstTextMs)), meanMedianElapsedMs: mean(stats.map(item => item.medianElapsedMs)),
      waveRates: waves.map(group => mean(group.map(model => model.stats.find(item => item.route === route)!.rate))) }
  })
  return { models: results, macro, comparisons: comparisons.filter(item => item.route !== 'random') }
}
