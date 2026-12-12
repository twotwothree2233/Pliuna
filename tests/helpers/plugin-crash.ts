import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ChatAdapter, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { invokeInstalledPlugin } from './plugin-call-fixture'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SubmissionFixtureStore as RuntimeStore } from './submission-store'
import { pluginCapabilityId } from '../../src/runtime/plugins/directory'
const [root, task, boundary] = process.argv.slice(2)
const pause = () => { process.send?.({ boundary }); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0) }
async function main() {
  const source = join(root!, 'source'); mkdirSync(source)
  const harness = boundary === 'harness-write-sent', dispatched = join(root!, 'dispatches')
  const receive = harness ? `if(m.method==='tools.execute'){require('node:fs').appendFileSync(${JSON.stringify(dispatched)},m.params.call_id+'\\n');return}` : ''
  writeFileSync(join(source, 'backend.cjs'), `const rl=require('node:readline').createInterface({input:process.stdin});rl.on('close',()=>process.exit());rl.on('line',line=>{const m=JSON.parse(line);if(!m.id)return;${receive}const result=m.method==='initialize'?{protocol_version:'0.1',plugin_id:m.params.plugin_id,capabilities:m.params.capabilities}:{value:'result '.repeat(3000)};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n')})`)
  writeFileSync(join(source, 'tool.json'), JSON.stringify({ id: 'echo', description: 'isolated crash fixture', when_to_use: 'test', input_schema: { type: 'object' }, output_schema: { type: 'object' }, effect: harness ? 'task-write' : 'read', timeout_ms: 10000, errors: [], examples: [] }))
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ manifest_version: '0.1', protocol_version: '0.1', id: 'fixture.crash', version: '1.0.0', access_level: 'task', contributes: [{ id: 'echo', kind: 'tool', entry: 'tool.json', description: 'isolated' }], backend: { runtime: 'app-node', entry: 'backend.cjs' } }))
  const adapter = new ChatAdapter(), models = new ModelService(adapter)
  const store = new RuntimeStore(root!, models, undefined, undefined, process.execPath), call = (type: string, extra = {}): any => store.handle({ type, ...(['plugin.plan','plugin.enable'].includes(type)?{task_id:task}:{}), ...extra })
  const installed = await call('plugin.internal.install', { source }); await call('plugin.trust', { digest: installed.digest, confirm_local_code: true, confirm_cross_task: false })
  const plan = await call('plugin.plan', { digest: installed.digest }); await call('plugin.enable', { digest: installed.digest, fingerprint: plan.fingerprint, confirm_cross_task: false })
  if (harness) {
    const model = 'plugin-crash-model', capability = pluginCapabilityId(installed.digest, 'echo')
    models.configure({ type: 'model.configure', configuration: { id: model, base_url: 'https://fixture.invalid/v1', wire_model_id: model,
      context_tokens: 100_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
    const tool = (name: string, args: unknown): Completion => ({ text: '', finish: 'tool_calls', usage: { prompt_tokens: 64, completion_tokens: 8 },
      calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
    adapter.complete = async (_config, _key, history) => {
      const last = history.at(-1)
      if (last?.role !== 'tool') return tool('invoke_plugin', { capability, arguments: {} })
      const data = JSON.parse(last.content!).data
      if (last.tool_call_id === 'invoke_plugin') return tool('await_plugin_approval', { operation_id: data.operation_id })
      return tool('continue_plugin', { operation_id: data.operation_id })
    }
    const request_key = randomUUID()
    const { request_id, run_id } = call('request.submit', { task_id: task, model_config_id: model, request_key, text: 'Write once with approval.', resource_ids: [], import_ids: [] })
    for (let n = 0; n < 400; n++) {
      const pending = store.snapshot(task!).approvals.find(item => item.decision === 'pending')
      if (pending && call('request.status', { task_id: task, request_id }).run_state === 'waiting') {
        call('approval.decide', { task_id: task, approval_id: pending.id, decision: 'approve' }); break
      }
      await delay(10)
    }
    for (let n = 0; n < 400 && !existsSync(dispatched); n++) await delay(10)
    if (!existsSync(dispatched)) throw Error('The write did not reach the plugin')
    process.send?.({ boundary, request_key, request_id, run_id, capability, digest: installed.digest })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    return
  }
  if (boundary === 'sent') {
    const processes = (store as any).pluginProcesses, execute = processes.execute.bind(processes)
    processes.execute = (copy: unknown, task: string, request: any) => execute(copy, task, { ...request, dispatch: (state: string) => { request.dispatch(state); if (state === 'sent') pause() } })
  }
  if (boundary === 'prepared') {
    const uploads = (store as any).pluginUploads, receive = uploads.receiveResult.bind(uploads)
    uploads.receiveResult = async (...args: any[]) => { await receive(...args); pause() }
  }
  await invokeInstalledPlugin(store, task!, pluginCapabilityId(installed.digest, 'echo'), {})
  if (boundary === 'committed') pause()
  throw Error('Boundary not reached')
}
void main().catch(error => { console.error(error instanceof Error ? error.message : 'Fixture failure'); process.exit(2) })
