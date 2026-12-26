export type BoundarySample = {
  model: string; pair: number; layout: 'split' | 'joined'; input: number | null; hit: number | null; elapsedMs: number
}

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return (sorted[middle]! + sorted[sorted.length - middle - 1]!) / 2
}

function valid(row: BoundarySample): row is BoundarySample & { input: number; hit: number } {
  return row.input !== null && row.hit !== null && Number.isSafeInteger(row.input) && row.input > 0 &&
    Number.isSafeInteger(row.hit) && row.hit >= 0 && row.hit <= row.input
}

export function summarizeBoundaries(rows: BoundarySample[]) {
  const models = [...new Set(rows.map(row => row.model))].map(model => {
    const samples = rows.filter(row => row.model === model && row.pair >= 0)
    const excluded: { pair: number; reason: string }[] = []
    const pairs = [...new Set(samples.map(row => row.pair))].flatMap(pair => {
      const group = samples.filter(row => row.pair === pair)
      const split = group.find(row => row.layout === 'split'), joined = group.find(row => row.layout === 'joined')
      if (group.length !== 2 || !split || !joined || !valid(split) || !valid(joined)) {
        excluded.push({ pair, reason: 'invalid-or-missing-pair' })
        return []
      }
      return [{ pair, split, joined, delta: joined.hit / joined.input - split.hit / split.input }]
    })
    const center = median(pairs.map(row => row.delta))
    const mad = median(pairs.map(row => Math.abs(row.delta - center)))
    const kept = pairs.filter(row => {
      if (pairs.length < 6 || Math.abs(row.delta - center) <= Math.max(0.3, 3.5 * 1.4826 * mad)) return true
      excluded.push({ pair: row.pair, reason: 'paired-rate-outlier' })
      return false
    })
    function stats(group: typeof pairs) {
      const measure = (layout: BoundarySample['layout']) => {
        const input = group.reduce((sum, row) => sum + row[layout].input, 0)
        const hit = group.reduce((sum, row) => sum + row[layout].hit, 0)
        return { input, hit, rate: input ? hit / input : null, zero: group.filter(row => !row[layout].hit).length,
          medianMs: group.length ? median(group.map(row => row[layout].elapsedMs)) : null }
      }
      return { count: group.length, split: measure('split'), joined: measure('joined') }
    }
    return { model, raw: stats(pairs), filtered: stats(kept), excluded }
  })
  function macro(mode: 'raw' | 'filtered', omit?: string) {
    const eligible = models.filter(model => model.model !== omit && model[mode].count >= 4)
    const mean = (layout: BoundarySample['layout']) => eligible.length ? eligible.reduce((sum, model) => sum + model[mode][layout].rate!, 0) / eligible.length : null
    return { models: eligible.length, split: mean('split'), joined: mean('joined') }
  }
  const sensitivity = models.map(({ model }) => ({ omitted: model, raw: macro('raw', model), filtered: macro('filtered', model) }))
  return { models, raw: macro('raw'), filtered: macro('filtered'), sensitivity }
}
