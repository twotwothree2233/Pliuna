import { expect, it } from 'vitest'
import { directoryCandidate, modelMetadata } from '../../src/runtime/model/metadata'
import { ModelDirectory } from '../../src/main/model-directory'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const payload = { openai: { id: 'openai', models: { 'exact/ID': { id: 'exact/ID', limit: { context: 100000, output: 8192 } } } } }
it('requires exact official provider and exact case-sensitive serving wire ID', () => {
  expect(directoryCandidate(payload, 'https://api.openai.com/v1', 'openai', 'exact/ID')).toMatchObject({ context_tokens: 100000 })
  for (const [base, provider, wire] of [['https://proxy.invalid/v1', 'openai', 'exact/ID'], ['https://api.openai.com/v1', 'other', 'exact/ID'], ['https://api.openai.com/v1', 'openai', 'exact/id']]) expect(directoryCandidate(payload, base!, provider!, wire!)).toBeNull()
})
it('preserves manual capacity overrides and unknown capabilities', () => {
  const value = modelMetadata({ id: 'x', context_tokens: 90000, max_output_tokens: 9000, conflicts: [] }, '2026-10-29', { context: false, output: true })
  expect(value.context_tokens.source).toBe('service'); expect(value.max_output_tokens.source).toBe('manual'); expect(value.capabilities.tools).toBe('unknown')
})
it('caches only public data, restores offline, clears independently and never sends credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-directory-')); const requests: any[] = []
  try {
    const cache = new ModelDirectory(root, async (url, options) => { requests.push({ url, options }); return new Response(JSON.stringify(payload)) })
    expect(await cache.lookup('https://api.openai.com/v1', 'openai', 'exact/ID')).toMatchObject({ candidate: null })
    expect(requests).toHaveLength(0)
    expect(await cache.lookup('https://api.openai.com/v1', 'openai', 'exact/ID', true)).toMatchObject({ candidate: { id: 'exact/ID' } })
    expect(requests[0].url).toBe('https://models.dev/api.json'); expect(requests[0].options.headers).toEqual({ accept: 'application/json' })
    const restarted = new ModelDirectory(root, async () => { throw Error('offline') })
    expect(await restarted.lookup('https://api.openai.com/v1', 'openai', 'exact/ID')).toMatchObject({ candidate: { id: 'exact/ID' } })
    restarted.clear(); expect(await restarted.lookup('https://api.openai.com/v1', 'openai', 'exact/ID')).toMatchObject({ candidate: null })
  } finally { rmSync(root, { recursive: true, force: true }) }
})
it('drops retired compaction bindings on restore and rejects new ones', async () => {
  const { ModelService } = await import('../../src/runtime/model/service')
  const model = { id:'main', base_url:'https://example.invalid/v1', wire_model_id:'main-wire', compatibility_profile:'chat-max-tokens', thinking_mode:'high' }
  const configuration = { ...model, compaction_model_id:'other', compaction_target:{ id:'other', revision:1, base_url:'https://other.invalid/v1' } }
  const service = new ModelService(undefined, undefined, {
    load: async () => ({ available:true, backend:'plain-file', records:[{ configuration, revision:1, protocol:'legacy', roles:[], key:'synthetic' }] }),
    save: async () => { throw Error('Restoring settings must not rewrite them') },
  })
  await service.restore()
  const [restored] = service.recoverySettings()
  expect(restored).toMatchObject(model)
  expect(restored).not.toHaveProperty('compaction_model_id')
  expect(restored).not.toHaveProperty('compaction_target')
  await expect(service.configureConnection({type:'model.configure', configuration, api_key:'synthetic', confirm_memory_only:true})).rejects.toMatchObject({code:'INVALID_REQUEST'})
  service.close()
})
it('does not fetch the public directory for a same-name custom proxy',async()=>{
 const root=mkdtempSync(join(tmpdir(),'pliuna-directory-proxy-'));let requests=0
 try{const cache=new ModelDirectory(root,async()=>{requests++;throw Error('unexpected')});expect(await cache.lookup('https://proxy.invalid/v1','openai','exact/ID',true)).toMatchObject({candidate:null});expect(requests).toBe(0)}finally{rmSync(root,{recursive:true,force:true})}
})
