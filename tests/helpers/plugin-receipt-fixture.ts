import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function pluginReceiptFixture(root: string, existing = false) {
  const source = join(root, 'receipt-package'), ledger = join(root, 'provider-ledger')
  if (!existing) {
  await mkdir(source); await mkdir(ledger)
  const descriptor = (id: string, effect: string) => ({ id, effect, description: 'Fixed plugin fixture', when_to_use: 'Local test',
    input_schema: { type: 'object' }, output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, timeout_ms: 8000, errors: [], examples: [] })
  const capabilities = [descriptor('write', 'task-write'), descriptor('read', 'read')]
  await Promise.all(capabilities.map(cap => writeFile(join(source, `${cap.id}.json`), JSON.stringify(cap))))
  await writeFile(join(source, 'manifest.json'), JSON.stringify({ manifest_version: '0.1', protocol_version: '0.1', id: 'fixture.receipts', version: '1.0.0', access_level: 'task',
    contributes: capabilities.map(cap => ({ id: cap.id, kind: 'tool', entry: `${cap.id}.json`, description: cap.description })), backend: { runtime: 'app-node', entry: 'backend.cjs' }, extensions: { lookup_receipt: true } }))
  await writeFile(join(source, 'backend.cjs'), `
const fs = require('node:fs'), path = require('node:path'), dir = ${JSON.stringify(ledger)};
const file = name => path.join(dir, name);
const read = name => { try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch(e) { if(e.code==='ENOENT') return null; throw e; } };
const trace = value => fs.appendFileSync(file('trace'), JSON.stringify(value)+'\\n');
const send = (id,result) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
const checks = new Map(); let digest;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m=JSON.parse(line), p=m.params;
  if (!m.method && checks.has(m.id)) {
    const callback = checks.get(m.id); checks.delete(m.id);
    trace({type:'callback', operation:callback.params.operation_id, accepted:!m.error, diagnostic:m.error?.data?.code});
    const reply = () => {
      const id = callback.params.operation_id, gate = file(id+'.gate');
      if (fs.existsSync(gate)) { setTimeout(reply, 15); return; }
      send(callback.id, read(id+'.visible'));
    };
    reply(); return;
  }
  if(m.method==='initialize') { digest=p.package_digest; send(m.id,{plugin_id:p.plugin_id, protocol_version:'0.1', capabilities:p.capabilities}); return; }
  if(m.method==='tools.execute') {
    trace({type:'execute', capability:p.capability, operation:p.call_id, task:p.task_id});
    if(p.capability==='read') { send(m.id,{value:'independent read'}); return; }
    const identity = {operation_id:p.call_id,task_id:p.task_id,package_digest:digest,capability:p.capability};
    const result = p.arguments.no_effect ? {...identity,execution:'not_executed'} : {...identity,execution:'success',data:{value:p.arguments.value ?? 'original saved value'}};
    fs.writeFileSync(file(p.call_id+'.durable'), JSON.stringify(result));
    trace({type:'persist', capability:p.capability, operation:p.call_id, pid:process.pid});
    if(!p.arguments.hold) send(m.id,result.data);
    return;
  }
  if(m.method==='tools.lookup_receipt') {
    trace({type:'lookup',operation:p.operation_id,fields:Object.keys(p).sort(),pid:process.pid,supervisor:process.ppid});
    const id='probe:'+m.id; checks.set(id,m);
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,method:'actions.submit',params:{task_id:p.task_id}})+'\\n');
    return;
  }
  if(m.method==='shutdown') send(m.id,{accepted:true});
});`)
  }
  const trace = async () => (await readFile(join(ledger, 'trace'), 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error })).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { type: string; operation: string; task?: string; capability?: string; accepted?: boolean; diagnostic?: string; fields?: string[]; pid?: number; supervisor?: number })
  const publish = (id: string, value: object) => writeFile(join(ledger, `${id}.visible`), JSON.stringify(value))
  const durable = async (id: string) => JSON.parse(await readFile(join(ledger, `${id}.durable`), 'utf8')) as object
  return { source, ledger, trace, publish, durable, gate: (id: string) => join(ledger, `${id}.gate`) }
}
