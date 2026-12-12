import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const scenarios = ['L01', 'L03', 'P04', 'L06']
const expected = ['desktop-source', 'desktop-packaged', 'web-source']
const cells = value => value === null || value === undefined ? '未采到' : String(value).replace(/[|\r\n]/g, ' ')
const entry = report => `${report.entry}-${report.packaged ? 'packaged' : 'source'}`
const tokenReport = exchanges => {
  const unknown = exchanges.filter(request => !request.usage).length
  const subtotal = key => unknown < exchanges.length ? exchanges.reduce((sum, request) => sum + (request.usage?.[key] ?? 0), 0) : null
  return { input: subtotal('prompt_tokens'), output: subtotal('completion_tokens'), unknown }
}

async function readDirectory(root) {
  const paths = await readdir(root, { withFileTypes: true, recursive: true })
  return Promise.all(paths.filter(file => file.isFile() && file.name === 'learning-live-baseline.json')
    .map(async file => JSON.parse(await readFile(join(file.parentPath, file.name), 'utf8'))))
}

const directories = process.argv.slice(2)
if (!directories.length) throw Error('Pass the Playwright output directories for the baseline matrix')
const reports = (await Promise.all(directories.map(readDirectory))).flat()
const pending = new Set(expected.flatMap(mode => scenarios.map(scenario => `${mode}/${scenario}`)))
let complete = true
console.log('| 入口 | 场景 / 回合 | 结果 | 首反馈 ms | 终态 ms | 派发 / 用量未知 | 输入 / 输出 token | 拒绝 / 介入 |')
console.log('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |')
for (const report of reports.sort((a, b) => entry(a).localeCompare(entry(b)) || scenarios.indexOf(a.scenario) - scenarios.indexOf(b.scenario))) {
  const key = `${entry(report)}/${report.scenario}`
  if (!pending.delete(key)) throw Error(`Duplicate or unexpected baseline evidence: ${key}`)
  const row = (...values) => console.log(`| ${[entry(report), ...values].map(cells).join(' | ')} |`)
  if (report.error || !report.facts.length) {
    complete = false
    row(report.scenario, `环境或计量失败：${report.error ?? '缺少用例'}`, null, null, null, null, null)
    continue
  }
  for (const fact of report.facts) {
    const requests = fact.upstream.exchanges, usage = tokenReport(requests)
    let outcome = fact.stopped ?? fact.status?.code ?? fact.status?.delivery_state ?? fact.status?.run_state ?? fact.status?.state ?? '未知'
    if (!fact.provider_version_verified || !fact.format_errors || !fact.intervention) {
      complete = false
      outcome += '（计量不完整）'
    }
    if (report.scenario === 'P04') outcome += `；${fact.views?.length ?? '未知'} 页、${fact.replies?.filter(reply => reply.kind === 'runner.answer').length ?? '未知'} 条正式答复`
    if (report.scenario === 'L06' && fact.turn === 'initial') outcome += `；${report.practice_submission ?? '未测提交'}`
    const host = fact.host_usage
    const discrepancy = host && (host.input !== usage.input || host.output !== usage.output || host.dispatched !== requests.length)
      ? `；宿主 ${host.dispatched} 派发 / ${host.reported} 回执` : ''
    row(`${report.scenario} / ${fact.turn}`, outcome, fact.first_feedback_ms, fact.terminal_ms,
      `${requests.length} / ${usage.unknown}${discrepancy}`, `${cells(usage.input)} / ${cells(usage.output)}`, `${fact.format_errors?.length ?? '?'} / ${fact.intervention?.length ?? '?'}`)
  }
}
if (pending.size) {
  complete = false
  console.error('Missing baseline evidence: ' + [...pending].join(', '))
}
if (!complete) process.exitCode = 1
