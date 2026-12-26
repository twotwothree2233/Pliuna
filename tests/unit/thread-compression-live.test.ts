import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, test } from 'vitest'
import type Database from 'better-sqlite3'
import { FileModelStore } from '../../src/main/file-model-store'
import { ChatAdapter, type ChatMessage } from '../../src/runtime/model/adapter'
import type { SavedConnection } from '../../src/runtime/model/persistence'
import { ModelService } from '../../src/runtime/model/service'
import { SubmissionFixtureStore } from '../helpers/submission-store'

test.skipIf(process.env.PLIUNA_CONTEXT_LIVE !== 'paid-replay')('serial delivery replay and concurrent review during quiz publication', async () => {
  const profile = new FileModelStore(process.env.PLIUNA_MODEL_PROFILE!).load()
  if (profile.error || profile.records.length !== 1) throw Error('Expected one configured model')
  const config = (profile.records[0] as SavedConnection).configuration
  let active = false, requests = 0, reviewed = false
  let previous: ChatMessage[] = []
  let addReview: (() => void) | undefined
  const counts: number[] = []
  class Probe extends ChatAdapter {
    override async complete(...args: Parameters<ChatAdapter['complete']>) {
      if (active || ++requests > 14 || args[0].wire_model_id !== config.wire_model_id) throw Error('Serial test guard')
      active = true
      try {
        const messages = args[2]
        expect(messages.slice(0,previous.length)).toEqual(previous)
        for (const item of messages.slice(previous.length)) {
          if (item.role !== 'tool') continue
          const count = JSON.parse(item.content!).data?.confirmed_count
          if (typeof count === 'number') counts.push(count)
        }
        previous = structuredClone(messages)
        const response = await super.complete(...args)
        const calls = response.calls.map(call => call.function.name)
        if (addReview && !reviewed && calls.some(name => ['create_quiz','publish_learning_material'].includes(name))) {
          addReview()
          reviewed = true
        }
        console.info({model:config.wire_model_id, requests, calls, counts, reviewed, hit:response.usage?.cached_prompt_tokens})
        return response
      } finally { active = false }
    }
  }
  const models = new ModelService(new Probe(), undefined, {load:async () => profile, save:async () => { throw Error('Read only') }})
  await models.restore()
  const root = mkdtempSync(join(tmpdir(),'pliuna-replay-'))
  const store = new SubmissionFixtureStore(root,models,{viewReplacement:true,contextPolicy:'continuous',skillLoading:'progressive'})
  try {
    const {db} = store as unknown as {db:Database.Database}
    const run = async (text:string, quiz:boolean) => {
      previous = []
      const task_id = store.create('匀速运动').task.id
      if (quiz) addReview = () => {
        const host = store.handle({type:'host.capabilities'}) as {runtime_epoch:string;workspace_generation:string}
        const stamp = () => ({expected_epoch:host.runtime_epoch, workspace_generation:host.workspace_generation, operation_key:crypto.randomUUID()})
        store.handle({type:'host.learning.card',action:'create',task_id,front:'单位换算',back:'一千米等于一千公尺',...stamp()})
        const flow = store.handle({type:'host.learning.card_flow',action:'open',...stamp()}) as import('../../src/shared/card-flow').FlowSnapshot
        const card = flow.current!
        store.handle({type:'host.learning.card_flow',action:'rate',task_id,card_id:card.card_id,item_id:card.item_id,active_ranges:[],
          expected_flow_revision:flow.flow_revision,expected_revision:card.revision,rating:3,elapsed_ms:0,...stamp()})
      }
      const {request_id} = store.handle({type:'request.submit',task_id,text,model_config_id:config.id,resource_ids:[],import_ids:[],
        learning_workspace:{delivery:'material',...(quiz ? {generate_quiz:true} : {})}}) as {request_id:string}
      const deadline = performance.now()+180000
      for (;;) {
        const status = store.handle({type:'request.status',task_id,request_id}) as {run_state:string;run_reason:string}
        if (status.run_state === 'completed') return task_id
        if (!['running','queued'].includes(status.run_state) || performance.now()>deadline) throw Error(`Run: ${status.run_state} ${status.run_reason}`)
        await delay(100)
      }
    }
    await run('按顺序执行，每步单独一轮：先调用 read_delivery_outcome({}) 查询本次请求。然后加载讲义创作技能，发布一份两句话的匀速运动讲义（publish_learning_material，after=continue），再单独调用 read_delivery_outcome({}) 核对交付数量。最后简短回复两次的数量。',false)
    expect(counts).toEqual([0,1])
    const task = await run('用 create_quiz 发布一道匀速运动单选题，题目为速度 3 米每秒行驶 4 秒的路程。无需参考学习记录，发布后结束。',true)
    expect(reviewed).toBe(true)
    expect(db.prepare("SELECT count(*) FROM practice_versions WHERE task_id=? AND kind='quiz'").pluck().get(task)).toBe(1)
    expect(db.prepare("SELECT count(*) FROM harness_call_receipts WHERE code='REVISION_CONFLICT'").pluck().get()).toBe(0)
  } finally { store.close(); rmSync(root,{recursive:true,force:true}) }
}, 400000)

test.skipIf(process.env.PLIUNA_CONTEXT_LIVE !== 'paid-routing')('serial growing prefix with and without thread routing', async () => {
  const saved = new FileModelStore(process.env.PLIUNA_MODEL_PROFILE!).load()
  if (saved.error || saved.records.length !== 1) throw Error('Expected one configured model')
  const { configuration, key } = saved.records[0] as SavedConnection
  const credential = key ?? saved.channels?.find(channel => channel.id === configuration.channel_id)?.key
  if (!credential) throw Error('Missing configured credential')
  for (const routed of [false,true]) {
    const partition = crypto.randomUUID()
    const messages: ChatMessage[] = [{role:'system',content:`Session ${partition}. Only acknowledge each synthetic dataset with OK.`}]
    const adapter = new ChatAdapter(async (url, options) => {
      const body = JSON.parse(String(options?.body))
      expect(!!body.prompt_cache_key).toBe(routed)
      return fetch(url,options)
    })
    let last = 0, eligible = 0, reused = 0
    for (let turn = 0; turn < 8; turn++) {
      messages.push({role:'user',content:`Batch ${turn}. ` + 'Uniform motion. Each measurement is 17 metres per second. '.repeat(turn ? 100 : 500) + ' Reply OK.'})
      const response = await adapter.complete(configuration,credential,messages,undefined,AbortSignal.timeout(90000),undefined,undefined,undefined,undefined,routed ? {prefixPartition:partition} : undefined)
      const input = response.usage?.prompt_tokens, hit = response.usage?.cached_prompt_tokens
      if (!input || hit == null || hit > input) throw Error('Invalid provider cache telemetry')
      console.info({routed,turn,input,hit,last})
      eligible += last
      reused += Math.min(hit,last)
      last = input
      messages.push({role:'assistant',content:response.text})
    }
    console.info({routed,eligible,reused,ratio:reused/eligible})
  }
}, 750000)

const scenarios = ['configured','threshold','tools','work',...(process.env.PLIUNA_FULL_WINDOW === '1' ? ['full-work'] : [])]
test.skipIf(process.env.PLIUNA_CONTEXT_LIVE !== 'paid-serial').each(scenarios)('real continuous capacity and cache reuse: %s', async scenario => {
  const saved = new FileModelStore(process.env.PLIUNA_MODEL_PROFILE!).load()
  if (saved.error || saved.records.length !== 1) throw Error('Expected one configured model')
  const record = saved.records[0] as SavedConnection
  const config = record.configuration
  const window = config.context_tokens
  if (!window || window < 60000 || window > 250000) throw Error('Unsupported fixture size')
  const compact = scenario === 'threshold'
  const full = scenario === 'full-work'
  const work = scenario === 'work' || full
  const localWindow = scenario === 'work' ? 11000 : compact ? Math.floor(window * 0.24) : window
  const fixture = { ...saved, records:[{ ...record,configuration:{...config,context_tokens:localWindow} }] }
  const marker = crypto.randomUUID().slice(0,8)
  const dataset = (size: number) => Array.from({ length: Math.ceil(size / 100) }, (_, index) =>
    `Lab sample ${index}: uniform motion on a straight track at constant speed. Calibration successful. No outliers observed. `).join('').slice(0,size)
  const toolRun = scenario === 'tools'
  const prompts = work ? [
    ...(full ? [6000,6000,6000,4500,1900,900,400].map((count,index) => `合成背景数据第${index+1}组，忽略重复内容，只回答收到。${'小车匀速行驶，观测数据正常。'.repeat(Math.round(count*window/240000))}\n只回答收到。`) : []),
    `实验代号 ${marker}。请按顺序用 read_request_material 从头逐页读完附件，每轮只读一页，严格按 next_offset 和 version 继续，直到 next_offset 为 null。读完后再单独调用一次 list_request_materials 核对附件数。最后只回复实验代号和资料末尾的校验数字。不要发布讲义。`,
  ] : toolRun ? [
    `实验代号 ${marker}。下方为合成数据，不用逐行处理。${'小车匀速行驶，观测数据正常。'.repeat(Math.ceil(window / 41))}\n请先调用 list_request_materials 查看本次请求的附件清单。无论有没有附件，查完只回复实验代号。`,
    '只回复上一次的实验代号。',
  ] : [
    `以下是练习背景数据，无需逐行处理。${dataset(Math.floor(window * 0.75))}\n请记住本次实验代号 ${marker}，小车速度更正为每秒 17 米，不是 12 米。后续所有计算都用更正后的速度。只回复“收到”。`,
    `补充背景数据，无需逐行处理。${dataset(Math.floor(window * 0.26))}\n请回答此前约定的实验代号和更正后速度下行驶 3 秒的路程。只输出代号和米数。`,
    '如果改为行驶 5 秒呢？只输出实验代号和米数。',
    '如果改为行驶 7 秒呢？只输出实验代号和米数。',
  ]
  let turn = 0, active = false, attempts = 0
  const answers: string[] = []
  const hits: (number | null)[] = []
  const prefixes: boolean[] = []
  let prefix: string | undefined, tools: string | undefined
  let previous: ChatMessage[] | undefined
  let summaries = 0, postSummary = 0
  class Probe extends ChatAdapter {
    override async complete(...args: Parameters<ChatAdapter['complete']>) {
      if (active || ++attempts > (full ? 20 : work ? 15 : 8) || args[0].wire_model_id !== config.wire_model_id) throw Error('Serial test guard')
      active = true
      const start = performance.now()
      try {
        const messages = args[2]
        const summary = [messages[0],messages.at(-1)].some(message => message?.content?.includes('CONTEXT CHECKPOINT COMPACTION'))
        if (work && summary) {
          expect(JSON.stringify(messages).includes('read_request_material')).toBe(true)
          if (previous && args[3]?.length) expect(messages.slice(0,previous.length)).toEqual(previous)
          summaries++
          previous = undefined
        }
        if (work && !summary && previous) {
          expect(JSON.stringify(messages.slice(0,previous.length)) === JSON.stringify(previous)).toBe(true)
          if (summaries) postSummary++
        }
        const response = await super.complete(...args)
        const input = response.usage?.prompt_tokens, hit = response.usage?.cached_prompt_tokens ?? null
        console.info({ model:config.wire_model_id, turn, summary, input, hit, output:response.usage?.completion_tokens,
          calls:response.calls.length, elapsedMs:Math.round(performance.now()-start) })
        if (!summary) {
          if (work && summaries && previous) hits.push(hit)
          if (toolRun && turn === 0 && previous) {
            expect(JSON.stringify(messages.slice(0,previous.length)) === JSON.stringify(previous)).toBe(true)
            expect(messages.at(-1)?.role).toBe('tool')
            expect(messages.some(message => message.content?.includes('"work_history":'))).toBe(false)
            hits.push(hit)
          }
          previous = structuredClone(messages)
          if (!work && turn === 1 && !prefix) {
            const end = messages.findIndex(message => message.content === prompts[turn])
            expect(end).toBe(compact ? 2 : 3)
            prefix = JSON.stringify(messages.slice(0,end+1)).slice(0,-1)
            tools = JSON.stringify(args[3])
          } else if (!work && turn > 1) {
            prefixes.push(!!prefix && JSON.stringify(messages).startsWith(prefix) && JSON.stringify(args[3]) === tools)
            hits.push(hit)
          }
          answers[turn] = response.text
        }
        return response
      } finally { active = false }
    }
  }
  const models = new ModelService(new Probe(), undefined, { load:async () => fixture, save:async () => { throw Error('Read only') } })
  await models.restore()
  const root = mkdtempSync(join(tmpdir(),'pliuna-context-'))
  const store = new SubmissionFixtureStore(root,models)
  try {
    const task_id = store.create('匀速运动练习').task.id
    const { db } = store as unknown as { db:Database.Database }
    const resource_ids:string[] = []
    if (work) {
      const source = Buffer.from('小车匀速行驶，观测数据正常。'.repeat(full ? 1000 : 700)+'校验数字：73916')
      const registration = store.handle({type:'material.internal.register',task_id,items:[{display_name:'实验数据',source:'text'}]}) as {items:{operation_id:string}[]}
      const operation_id = registration.items[0]!.operation_id
      store.handle({type:'material.internal.begin',task_id,operation_id,byte_length:source.length,media_type:'text/plain; charset=utf-8'})
      store.handle({type:'material.internal.chunk',task_id,operation_id,offset:0,data:source.toString('base64')})
      const saved = await store.handle({type:'material.internal.finish',task_id,operation_id}) as {resource:{id:string}}
      resource_ids.push(saved.resource.id)
    }
    for (const text of prompts) {
      previous = undefined
      const { request_id } = store.handle({ type:'request.submit', task_id, text, model_config_id:config.id,
        resource_ids:turn === prompts.length-1 ? resource_ids : [], import_ids:[], learning_workspace:{ delivery:'sidebar' } }) as { request_id:string }
      const start = performance.now()
      for (;;) {
        const status = store.handle({ type:'request.status',task_id,request_id }) as { run_state:string; run_reason:string }
        if (status.run_state === 'completed') break
        if (!['queued','running'].includes(status.run_state) || performance.now()-start > 180000) throw Error(`Turn ${turn}: ${status.run_state} ${status.run_reason}`)
        await delay(100)
      }
      turn++
    }
    const installed = db.prepare('SELECT covered, content FROM thread_context_summary').all() as { covered:number; content:string }[]
    if (work) {
      console.info({localWindow,summaries,postSummary,hits,measurements:db.prepare('SELECT purpose,estimated_input FROM context_measurements ORDER BY rowid').all()})
      expect(summaries).toBeGreaterThan(0)
      expect(postSummary).toBeGreaterThan(0)
      expect(hits.some(hit => hit !== null && hit > 0)).toBe(true)
      expect(answers.at(-1)?.includes(marker) && answers.at(-1)?.includes('73916')).toBe(true)
      return
    }
    if (toolRun) {
      expect(installed).toHaveLength(0)
      expect(answers.map(answer => answer.includes(marker))).toEqual([true,true])
      expect(hits.some(hit => hit !== null && hit > 0)).toBe(true)
      return
    }
    const content = installed[0]?.content ?? ''
    const checks = [51,85,119].map((distance,index) => answers[index+1]?.includes(marker) && answers[index+1]?.includes(String(distance)))
    const measurements = db.prepare(`SELECT purpose,measurement,estimated_input,estimation_error FROM context_measurements ORDER BY rowid`).all() as { purpose:string;measurement:string;estimated_input:number;estimation_error:number }[]
    console.info({ localWindow, measurements, summaryChars:content.length, covered:installed[0]?.covered, checks, prefixes, hits })
    expect(measurements.filter(item => item.purpose === 'summary')).toHaveLength(compact ? 1 : 0)
    expect(measurements.slice(-2).every(item => item.measurement === 'usage-plus-delta' && item.estimation_error !== null && Math.abs(item.estimation_error) < item.estimated_input * 0.05)).toBe(true)
    expect(installed).toHaveLength(compact ? 1 : 0)
    if (compact) {
      expect(installed[0]?.covered).toBe(1)
      expect(content.includes(marker) && content.includes('17')).toBe(true)
    } else expect(measurements[1]?.measurement).toBe('usage-plus-delta')
    expect(checks).toEqual([true,true,true])
    expect(prefixes.length >= 2 && prefixes.every(Boolean)).toBe(true)
    expect(hits.some(hit => hit !== null && hit > 0)).toBe(true)
  } finally {
    store.close()
    rmSync(root,{ recursive:true,force:true })
  }
}, 750000)
