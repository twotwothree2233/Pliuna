import { ContractError, assertContract } from '../../shared/validation'
import { thinkingLevels } from '../../shared/thinking'
import { diagnosticContext, inputDiagnostic, issue, type InputIssue } from '../../shared/input-diagnostic'
import { approvalInput } from './approval-input'
import { jsonIssue } from './json-diagnostic'
import { correctionFeedback, noToolsIssue, rejectedTools } from './result-input'
import { randomUUID } from 'node:crypto'
import type { ExecutionScope, HostModelRequest, ModelConfiguration } from '../../shared/contracts.generated'
import { modelTools } from './tools'
import defaults from '../../shared/contracts/development-defaults.json'
import { ChatAdapter, ModelError, endpoint, type ChatMessage, type Completion, type ToolDefinition } from './adapter'
import { legacyMetadata, unknownCapabilities } from './metadata'
import { modelProtocol } from './protocol'
import { deadline, modelRequestDeadline } from './limits'
import { requestAccounting, type RequestAccounting, type RequestPurpose } from './accounting'
import type { CapabilityReport, ChannelEntry, ModelChannel, SavedChannel } from './channels'
import type { ModelPersistence, SavedConnection } from './persistence'
import { captureExecutionScope, requestEvidence, type RequestEvidence, type RequestLink } from './request-evidence'
import { capacityPlan, rejectedContext } from './capacity'

export type ConnectionTest = { status: 'connected' } | { status: 'failed'; code: string }
interface Configuration { config: ModelConfiguration; key: string; channel: string; roles: Set<'main' | 'approval' | 'compaction'>; locks: number; revision: number; remembered?: boolean; credentialMissing?: boolean; connectionTest?: ConnectionTest; capabilities?: CapabilityReport }
function connection({ protocol, base_url, compatibility_profile }: Pick<ModelChannel, 'protocol' | 'base_url' | 'compatibility_profile'>) {
  const address = endpoint(base_url, 'models')
  if (protocol === 'ollama' && !['localhost','127.0.0.1','[::1]'].includes(new URL(address).hostname)) throw new ContractError('LOCAL_MODEL_REQUIRED', 'Ollama requires a local address')
  if (protocol === 'anthropic' && compatibility_profile !== 'chat-max-tokens') throw new ContractError('INVALID_CONFIGURATION', 'Messages requires max_tokens')
  return { base_url, compatibility_profile, ...(protocol !== undefined ? { protocol } : {}) }
}
type ModelLane = 'foreground' | 'background'
interface Job { task: string; channel: string; lane: ModelLane; parallelChannel: boolean; exclusive: boolean; signal: AbortSignal; run: () => Promise<unknown>; resolve: (v: any) => void; reject: (e: unknown) => void; abort: () => void }
export class ModelScheduler {
  private active = 0
  private activeBackground = 0
  private channels = new Map<string, number>()
  private exclusiveChannels = new Set<string>()
  private backgroundChannels = new Map<string, number>()
  private pending: Job[] = []
  private taskOrder: string[] = []
  private lastTask: string | undefined
  schedule<T>(task: string, channel: string, signal: AbortSignal, run: () => Promise<T>, lane: ModelLane = 'foreground', parallelChannel = false, exclusive = false): Promise<T> {
    if (signal.aborted) return Promise.reject(new ModelError('MODEL_CANCELLED'))
    if (this.pending.length >= defaults.queues.model_pending_app) return Promise.reject(new ModelError('MODEL_QUEUE_FULL'))
    return new Promise<T>((resolve, reject) => {
      const job: Job = { task, channel, lane, parallelChannel, exclusive, signal, run, resolve, reject, abort: () => { const index = this.pending.indexOf(job); if (index >= 0) { this.pending.splice(index, 1); reject(new ModelError('MODEL_CANCELLED')); this.pump() } } }
      if (!this.taskOrder.includes(task)) this.taskOrder.push(task)
      this.pending.push(job); signal.addEventListener('abort', job.abort, { once: true }); this.pump()
    })
  }
  private pump(): void {
    while (this.active < defaults.queues.model_active_app) {
      const eligible = (j: Job) => {
        if (this.exclusiveChannels.has(j.channel) || j.exclusive && this.channels.has(j.channel)) return false
        const channelSlots = defaults.queues.model_active_channel + Number(j.parallelChannel)
        return !j.signal.aborted && (this.channels.get(j.channel) ?? 0) < channelSlots
          && (j.lane === 'foreground' || this.activeBackground < Math.max(1, defaults.queues.model_active_app - 1)
            && (this.backgroundChannels.get(j.channel) ?? 0) < Math.max(1, channelSlots - 1))
      }
      this.taskOrder = this.taskOrder.filter(task => task === this.lastTask || this.pending.some(job => job.task === task))
      let index = -1
      const start = this.lastTask === undefined ? 0 : this.taskOrder.indexOf(this.lastTask) + 1
      for (let n = 0; n < this.taskOrder.length; n++) {
        const task = this.taskOrder[(start + n) % this.taskOrder.length]!
        index = this.pending.findIndex(job => job.task === task && eligible(job))
        if (index >= 0) break
      }
      if (index < 0) return
      const job = this.pending.splice(index, 1)[0]!
      this.lastTask = job.task
      job.signal.removeEventListener('abort', job.abort)
      if (job.signal.aborted) { job.reject(new ModelError('MODEL_CANCELLED')); continue }
      this.active++
      if (job.exclusive) this.exclusiveChannels.add(job.channel)
      this.channels.set(job.channel, (this.channels.get(job.channel) ?? 0) + 1)
      if (job.lane === 'background') {
        this.activeBackground++
        this.backgroundChannels.set(job.channel, (this.backgroundChannels.get(job.channel) ?? 0) + 1)
      }
      Promise.resolve().then(() => { if (job.signal.aborted) throw new ModelError('MODEL_CANCELLED'); return job.run() }).then(job.resolve, job.reject).finally(() => {
        this.active--
        if (job.exclusive) this.exclusiveChannels.delete(job.channel)
        const remaining = this.channels.get(job.channel)! - 1
        if (remaining) this.channels.set(job.channel, remaining)
        else this.channels.delete(job.channel)
        if (job.lane === 'background') {
          this.activeBackground--
          const background = this.backgroundChannels.get(job.channel)! - 1
          if (background) this.backgroundChannels.set(job.channel, background)
          else this.backgroundChannels.delete(job.channel)
        }
        this.pump()
      })
    }
  }
}
export interface ModelLease { id: string; revision: number; config: ModelConfiguration; release: () => void; lane?: ModelLane; parallelChannel?: boolean; accounting?: (event: RequestAccounting) => void; evidence?: (event: RequestEvidence) => string; owner?: ExecutionScope }
function restoredConfiguration(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const { compaction_model_id, compaction_target, ...configuration } = value as Record<string, unknown>
  const limits = configuration.limits
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return configuration
  // Drop retired cumulative ceilings only when loading an existing connection.
  // Current per-request limits and unknown fields still pass strict validation.
  const current: Record<string, unknown> = { ...limits }
  for (const field of ['run_tokens', 'run_model_requests', 'run_tool_requests', 'run_wall_ms']) delete current[field]
  return { ...configuration, limits: current }
}

export class ModelService {
  private configurations = new Map<string, Configuration>()
  private channelConfigurations = new Map<string, ChannelEntry>()
  private channelDiscoveries = new Map<string, number>()
  private allControllers = new Set<AbortController>()
  private lifetime = new AbortController()
  private operations = new Map<string, AbortController>()
  private saving = false
  private approvalId = ''
  get approvalModel() { return this.approvalId }
  private storage = { available: false, backend: 'unavailable', error: '' }
  constructor(readonly adapter = new ChatAdapter(), private scheduler = new ModelScheduler(), private persistence?: ModelPersistence, private protocol = modelProtocol) {}
  async restore(): Promise<void> {
    if (!this.persistence) return
    try {
      const loaded = await this.persistence.load()
      this.storage = { available: loaded.available, backend: loaded.backend, error: loaded.error ?? '' }
      if (loaded.error) return
      const restored = new Map<string, Configuration>()
      const approvals: string[] = []
      for (const raw of loaded.channels ?? []) {
        assertContract<HostModelRequest>('host_model_request', { type: 'model.channel.configure', channel: { id: raw.id, name: raw.name, ...connection(raw) }, api_key: raw.key ?? '', confirm_memory_only: true })
        endpoint(raw.base_url, 'chat/completions'); this.checkKey(raw.key ?? '')
        if (this.channelConfigurations.has(raw.id) || !Number.isSafeInteger(raw.revision) || raw.revision < 1) throw new Error()
        this.channelConfigurations.set(raw.id, { ...raw, remembered: true })
      }
      for (const raw of loaded.records) {
        const saved = raw as SavedConnection
        if (!saved || !Number.isSafeInteger(saved.revision) || saved.revision < 1 || typeof saved.protocol !== 'string' || !Array.isArray(saved.roles) || saved.roles.some(role => role !== 'main' && role !== 'approval' && role !== 'compaction') || (saved.key !== null && typeof saved.key !== 'string')) throw new Error()
        const entry = this.prepare({ type: 'model.configure', configuration: restoredConfiguration(saved.configuration), api_key: saved.key ?? '', confirm_memory_only: true }, saved.key === null)
        if (restored.has(entry.config.id)) throw new Error()
        entry.revision = saved.revision; entry.remembered = true; entry.credentialMissing = saved.key === null
        if (saved.protocol === this.protocol && !entry.credentialMissing) {
          entry.roles = new Set(saved.roles)
          const report = saved.capabilities
          if (report && typeof report.stream === 'boolean' && [report.tools, report.structured_output].every(value => value === null || typeof value === 'boolean') && typeof report.tested_at === 'string' && Number.isFinite(Date.parse(report.tested_at)) && report.errors && Object.values(report.errors).every(code => typeof code === 'string' && /^[A-Z_]+$/.test(code))) entry.capabilities = report
        }
        restored.set(entry.config.id, entry)
        if (saved.automaticApproval === true) approvals.push(entry.config.id)
        const channel = entry.config.channel_id ? this.channelConfigurations.get(entry.config.channel_id) : undefined
        if (loaded.channels && (!channel || channel.protocol !== entry.config.protocol || channel.base_url !== entry.config.base_url || channel.compatibility_profile !== entry.config.compatibility_profile || (saved.key !== null && channel.key !== saved.key))) throw new Error()
        // Validate shared channel invariants against the entries already restored.
        this.configurations = restored
      }
      this.deriveChannels()
      this.approvalId = approvals.length === 1 ? approvals[0]! : ''
    } catch { this.configurations.clear(); this.channelConfigurations.clear(); this.storage.error = this.storage.backend === 'plain-file' ? 'SETTINGS_READ_FAILED' : 'SECURE_STORAGE_READ_FAILED' }
  }
  channelList() { return [...this.channelConfigurations.values()].map(({ key, ...channel }) => ({ ...channel, credential_missing: key === null, occupied: this.saving || this.channelDiscoveries.has(channel.id) || [...this.configurations.values()].some(e => e.config.channel_id === channel.id && e.locks > 0) })) }
  private deriveChannels() {
    for (const entry of this.configurations.values()) {
      const id = entry.config.channel_id ?? 'legacy:' + entry.channel
      entry.config.channel_id = id
      if (!this.channelConfigurations.has(id)) this.channelConfigurations.set(id, { id, name: new URL(entry.config.base_url).host, ...connection(entry.config), key: entry.credentialMissing ? null : entry.key, revision: 1, remembered: !!entry.remembered })
      else if (id.startsWith('legacy:')) {
        const channel = this.channelConfigurations.get(id)!
        if (channel.key === null && !entry.credentialMissing) channel.key = entry.key
        channel.remembered ||= !!entry.remembered
      }
    }
  }
  async configureChannel(raw: unknown) {
    assertContract<HostModelRequest>('host_model_request', raw)
    if (raw.type !== 'model.channel.configure') throw new ContractError('INVALID_REQUEST', 'Expected channel configuration')
    this.idle(); connection(raw.channel); this.checkKey(raw.api_key)
    const old = this.channelConfigurations.get(raw.channel.id)
    if (raw.use_saved_credential && (!old || old.key === null || raw.api_key || old.protocol !== raw.channel.protocol || old.base_url !== raw.channel.base_url)) throw new ContractError('CREDENTIAL_REQUIRED', 'Channel credential is unavailable')
    if (raw.remember_connection && !(this.storage.backend === 'plain-file' ? raw.confirm_plaintext_storage : false)) throw new ContractError('CONFIRMATION_REQUIRED', 'Explicitly confirm plaintext credential storage')
    const affected = [...this.configurations.values()].filter(e => e.config.channel_id === raw.channel.id)
    if (affected.some(e => e.locks)) throw new ContractError('CONFIGURATION_BUSY', 'Channel is occupied')
    const key = raw.use_saved_credential ? old!.key! : raw.api_key
    if (this.channelDiscoveries.has(raw.channel.id)) throw new ContractError('CONFIGURATION_BUSY', 'Channel discovery is in progress')
    const changed = !old || old.protocol !== raw.channel.protocol || old.base_url !== raw.channel.base_url || old.compatibility_profile !== raw.channel.compatibility_profile || old.key !== key
    const channel: ChannelEntry = { ...raw.channel, key, remembered: !!raw.remember_connection, revision: (old?.revision ?? 0) + 1 }
    const channels = new Map(this.channelConfigurations).set(channel.id, channel), next = new Map(this.configurations)
    for (const entry of affected) {
      const { protocol, ...config } = entry.config
      next.set(config.id, { ...entry, config: { ...config, ...connection(channel) }, key, credentialMissing: false, channel: new URL(channel.base_url).origin, remembered: channel.remembered,
        ...(changed ? { roles: new Set<never>(), capabilities: undefined, connectionTest: undefined, revision: entry.revision + 1 } : {}) })
    }
    if (channel.remembered || old?.remembered || affected.some(e => e.remembered)) await this.persist(next, channels)
    this.channelConfigurations = channels; this.configurations = next
    return this.channelList()
  }
  async setThinking(input: Extract<HostModelRequest, { type: 'model.thinking' }>) {
    this.idle()
    const entry = this.entry(input.model_id)
    this.assertCredential(entry)
    if (entry.locks || entry.revision !== input.expected_revision) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied or changed')
    if (entry.config.thinking_mode === input.thinking_mode) return true
    if (!thinkingLevels(entry.config.protocol).includes(input.thinking_mode)) throw new ContractError('INVALID_CONFIGURATION', 'Unsupported reasoning level')
    const config = { ...entry.config, thinking_mode: input.thinking_mode }
    const next = new Map(this.configurations).set(config.id, { ...entry, config, revision: entry.revision + 1 })
    if (entry.remembered) await this.persist(next)
    this.configurations = next
    return true
  }
  async configureChannelModel(raw: unknown) {
    assertContract<HostModelRequest>('host_model_request', raw)
    if (raw.type !== 'model.channel.model') throw new ContractError('INVALID_REQUEST', 'Expected channel model')
    this.idle()
    const channel = this.channelConfigurations.get(raw.channel_id)
    if (!channel || channel.key === null) throw new ContractError('CREDENTIAL_REQUIRED', 'Configure the channel first')
    const previous = this.configurations.get(raw.configuration.id)
    if (previous && previous.config.channel_id !== channel.id) throw new ContractError('INVALID_CONFIGURATION', 'A model cannot change channel identity')
    if ([...this.configurations.values()].some(e => e.config.id !== raw.configuration.id && e.config.channel_id === channel.id && e.config.wire_model_id === raw.configuration.wire_model_id)) throw new ContractError('INVALID_CONFIGURATION', 'Model ID already exists in this channel')
    return this.configureConnection({ type: 'model.configure', configuration: { ...raw.configuration, channel_id: channel.id, ...connection(channel) }, api_key: channel.key, confirm_memory_only: true, remember_connection: channel.remembered, ...(channel.remembered ? { confirm_plaintext_storage: true } : {}) })
  }
  async discoverChannel(id: string, operationId: string) {
    const channel = this.channelConfigurations.get(id)
    if (!channel || channel.key === null) throw new ContractError('CREDENTIAL_REQUIRED', 'Configure the channel first')
    this.idle()
    this.channelDiscoveries.set(id, (this.channelDiscoveries.get(id) ?? 0) + 1)
    try { return await this.operation(operationId, signal => this.scheduler.schedule('configuration:' + operationId, new URL(channel.base_url).origin, signal, () => this.adapter.catalogue(channel, channel.key!, signal))) }
    finally { const remaining = this.channelDiscoveries.get(id)! - 1; if (remaining) this.channelDiscoveries.set(id, remaining); else this.channelDiscoveries.delete(id) }
  }
  async removeChannel(id: string) {
    if (this.channelDiscoveries.has(id)) throw new ContractError('CONFIGURATION_BUSY', 'Channel discovery is in progress')
    this.idle(); const channel = this.channelConfigurations.get(id)
    if (!channel) throw new ContractError('MODEL_NOT_CONFIGURED', 'Channel absent')
    if ([...this.configurations.values()].some(e => e.config.channel_id === id)) throw new ContractError('CONFIGURATION_BUSY', 'Remove channel models first')
    const channels = new Map(this.channelConfigurations); channels.delete(id)
    if (channel.remembered) await this.persist(this.configurations, channels)
    this.channelConfigurations = channels
  }
  storageStatus(): unknown { return this.storage }
  recoverySettings(): ModelConfiguration[] { return [...this.configurations.values()].map(entry => structuredClone(entry.config)) }
  busy(): boolean { return this.saving || this.operations.size > 0 || this.allControllers.size > 0 || [...this.configurations.values()].some(e => e.locks > 0) }
  private idle(): void { if (this.saving) throw new ContractError('CONFIGURATION_BUSY', 'Secure configuration update is in progress') }
  private prepare(input: unknown, credentialMissing = false): Configuration {
    this.idle()
    assertContract<HostModelRequest>('host_model_request', input)
    if (input.type !== 'model.configure') throw new ContractError('INVALID_REQUEST', 'Expected model.configure')
    const config = input.configuration
    connection(config)
    if (config.id === 'fixture') throw new ContractError('INVALID_CONFIGURATION', 'Distinct model ID is required')
    this.checkKey(input.api_key)
    const previous = this.configurations.get(config.id), channel = new URL(config.base_url).origin
    if (previous?.locks) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied')
    for (const [id, entry] of this.configurations) {
      if (id === config.id) continue
      if (config.channel_id && entry.config.channel_id ? entry.config.channel_id !== config.channel_id : entry.channel !== channel) continue
      // One origin is one credential boundary; model-specific fields remain independent.
      const sharedChanged = entry.config.protocol !== config.protocol || entry.config.base_url !== config.base_url || (!entry.credentialMissing && !credentialMissing && entry.key !== input.api_key) || entry.config.compatibility_profile !== config.compatibility_profile
      if (sharedChanged) throw new ContractError(entry.locks ? 'CONFIGURATION_BUSY' : 'CHANNEL_CONFIGURATION_CONFLICT', 'Shared channel address, profile and credential must remain consistent')
    }
    const same = previous && JSON.stringify(previous.config) === JSON.stringify(config) && previous.key === input.api_key && !previous.credentialMissing
    return { config: structuredClone(config), key: input.api_key, roles: same ? new Set(previous.roles) : new Set(), capabilities: same ? previous.capabilities : undefined, connectionTest: same ? previous.connectionTest : undefined, locks: 0, revision: same ? previous.revision : (previous?.revision ?? 0) + 1, channel }
  }
  configure(input: unknown): unknown {
    const entry = this.prepare(input)
    this.configurations.set(entry.config.id, entry)
    this.deriveChannels()
    return this.list()
  }
  async setApprovalModel(id: string) {
    this.idle()
    const selected = id ? this.entry(id) : undefined
    if (selected) this.assertCredential(selected)
    if (id !== this.approvalId && (selected?.remembered || this.configurations.get(this.approvalId)?.remembered)) {
      await this.persist(this.configurations, this.channelConfigurations, id)
    }
    this.approvalId = id
    return { mode: id ? 'assisted' : 'manual', model_id: id }
  }
  private async persist(next: Map<string, Configuration>, channels = this.channelConfigurations, approvalId = this.approvalId): Promise<void> {
    this.idle()
    if (this.storage.backend === 'plain-file' && (!this.storage.available || this.storage.error)) throw new ContractError(this.storage.error || 'SETTINGS_UNAVAILABLE', 'Settings files are unavailable; inspect files before saving again')
    if (!this.persistence || !this.storage.available || this.storage.error) throw new ContractError(this.storage.error || 'SECURE_STORAGE_UNAVAILABLE', 'Secure storage is unavailable; nothing was saved and no plaintext fallback is permitted')
    const records: SavedConnection[] = [...next.values()].filter(entry => entry.remembered).map(entry => ({ configuration: entry.config, key: entry.credentialMissing ? null : entry.key, revision: entry.revision, protocol: this.protocol, roles: [...entry.roles], ...(entry.capabilities ? { capabilities: entry.capabilities } : {}), ...(entry.config.id === approvalId ? { automaticApproval: true as const } : {}) }))
    this.saving = true
    try { await this.persistence.save(records, [...channels.values()].filter(c => c.remembered).map(({ remembered, ...c }): SavedChannel => c)) }
    catch (error) {
      if (this.storage.backend === 'plain-file') {
        const code = error instanceof Error && /^SETTINGS_[A-Z_]+$/.test(error.message) ? error.message : 'SETTINGS_WRITE_FAILED'
        this.storage.error = code === 'SETTINGS_TIMEOUT' ? 'SETTINGS_RESULT_UNKNOWN' : code
        throw new ContractError(this.storage.error, 'Settings save did not complete; restart and inspect actual files before retrying. No automatic replay')
      }
      if (error instanceof Error && error.message === 'SECURE_STORAGE_TIMEOUT') {
        this.storage.error = 'SECURE_STORAGE_RESULT_UNKNOWN'
        throw new ContractError('SECURE_STORAGE_RESULT_UNKNOWN', 'Secure write result is unknown; do not retry. Restart and inspect the restored configuration')
      }
      throw new ContractError('SECURE_STORAGE_WRITE_FAILED', 'Secure configuration write failed; previous state was retained')
    }
    finally { this.saving = false }
  }
  async configureConnection(raw: unknown): Promise<unknown> {
    assertContract<HostModelRequest>('host_model_request', raw)
    if (raw.type !== 'model.configure') throw new ContractError('INVALID_REQUEST', 'Expected model.configure')
    if (raw.remember_connection && !(this.storage.backend === 'plain-file' ? raw.confirm_plaintext_storage : raw.confirm_secure_storage)) throw new ContractError('CONFIRMATION_REQUIRED', 'Explicitly confirm the selected credential storage')
    let input = raw
    if (raw.use_saved_credential) {
      const previous = this.entry(raw.configuration.id)
      if (previous.credentialMissing || raw.api_key || previous.config.protocol !== raw.configuration.protocol || previous.config.base_url !== raw.configuration.base_url || previous.config.compatibility_profile !== raw.configuration.compatibility_profile) throw new ContractError('CREDENTIAL_REQUIRED', 'Reusing a credential requires the same saved address and profile')
      input = { ...raw, api_key: previous.key }
    }
    const previous = this.configurations.get(raw.configuration.id)
    if (!input.configuration.channel_id) input = { ...input, configuration: { ...input.configuration, channel_id: previous?.config.channel_id ?? 'legacy:' + new URL(input.configuration.base_url).origin } }
    const declared = input.configuration.channel_id ? this.channelConfigurations.get(input.configuration.channel_id) : undefined
    if (raw.configuration.channel_id && declared && (declared.protocol !== input.configuration.protocol || declared.base_url !== input.configuration.base_url || declared.compatibility_profile !== input.configuration.compatibility_profile || declared.key !== input.api_key)) throw new ContractError('CHANNEL_CONFIGURATION_CONFLICT', 'Edit shared connection through channel settings')
    const entry = this.prepare(input)
    entry.remembered = raw.remember_connection === true
    const next = new Map(this.configurations).set(entry.config.id, entry)
    const channels = new Map(this.channelConfigurations), id = entry.config.channel_id!
    const old = channels.get(id)
    if (!old || !raw.configuration.channel_id) channels.set(id, { id, name: old?.name ?? new URL(entry.config.base_url).host, ...connection(entry.config), key: entry.key, revision: old?.revision ?? 1, remembered: [...next.values()].some(e => e.config.channel_id === id && e.remembered) })
    if (entry.remembered || previous?.remembered) await this.persist(next, channels)
    this.channelConfigurations = channels; this.configurations = next
    return this.list()
  }
  async remember(id: string): Promise<void> {
    this.idle(); const entry = this.entry(id)
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied')
    const next = new Map(this.configurations).set(id, { ...entry, remembered: true })
    const channels = new Map(this.channelConfigurations), channel = channels.get(entry.config.channel_id!)
    if (channel) channels.set(channel.id, { ...channel, remembered: true })
    await this.persist(next, channels); this.channelConfigurations = channels; this.configurations = next
  }
  async deleteCredential(id: string): Promise<void> {
    this.idle(); const entry = this.entry(id)
    if (this.channelDiscoveries.has(entry.config.channel_id!)) throw new ContractError('CONFIGURATION_BUSY', 'Channel discovery is in progress')
    const affected = [...this.configurations].filter(([, other]) => entry.config.channel_id && other.config.channel_id ? other.config.channel_id === entry.config.channel_id : other.channel === entry.channel)
    if (affected.some(([, other]) => other.locks)) throw new ContractError('CONFIGURATION_BUSY', 'Related channel is occupied')
    const next = new Map(this.configurations)
    for (const [modelId, other] of affected) next.set(modelId, { ...other, key: '', credentialMissing: true, roles: new Set(), capabilities: undefined, connectionTest: undefined, revision: other.revision + 1 })
    const channels = new Map(this.channelConfigurations)
    for (const [, other] of affected) { const c = channels.get(other.config.channel_id!); if (c) channels.set(c.id, { ...c, key: null, revision: c.revision + 1 }) }
    if (affected.some(([, other]) => other.remembered)) await this.persist(next, channels)
    this.channelConfigurations = channels; this.configurations = next
  }
  async removeConnection(id: string): Promise<void> {
    this.idle(); const entry = this.entry(id)
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied')
    const next = new Map(this.configurations); next.delete(id)
    if (entry.remembered) await this.persist(next)
    this.configurations = next
    if (id === this.approvalId) this.approvalId = ''
  }
  contextModel(id: string) {
    const entry = this.entry(id)
    return { id, config:entry.config, revision:entry.revision }
  }
  list(): unknown {
    const status = (value: boolean | null) => value === null ? 'unknown' : value ? 'supported' : 'unsupported'
    return [...this.configurations].map(([id, entry]) => {
      const report = entry.capabilities
      const capabilities = report ? { streaming: status(report.stream), tools: status(report.tools), structured_output: status(report.structured_output) }
        : entry.roles.has('main') ? { tools: 'supported', streaming: 'supported' } : {}
      return { ...entry.config, id, revision: entry.revision, roles: [...entry.roles], occupied: entry.locks > 0 || this.saving,
        credential_storage: entry.remembered ? (this.storage.backend === 'plain-file' ? 'plain-file' : 'system-secure') : 'memory-only', credential_missing: !!entry.credentialMissing,
        ...(entry.connectionTest ? { connection_test: { ...entry.connectionTest } } : {}), ...(report ? { capabilities: structuredClone(report) } : {}),
        metadata: { ...(entry.config.metadata ?? legacyMetadata()), capabilities: { ...unknownCapabilities(), ...capabilities } } }
    })
  }
  private entry(id: string): Configuration { const entry = this.configurations.get(id); if (!entry) throw new ContractError('MODEL_NOT_CONFIGURED', 'Model configuration is absent'); return entry }
  private assertCredential(entry: Configuration): void { if (entry.credentialMissing) throw new ContractError('CREDENTIAL_REQUIRED', 'Credential was deleted; enter a new credential') }
  private checkKey(key: string): void {
    if (/[^\x21-\x7e]/.test(key)) throw new ContractError('INVALID_CREDENTIAL', 'Credential must contain visible ASCII only; remove whitespace')
  }
  cancel(operationId: string): unknown {
    const controller = this.operations.get(operationId)
    if (!controller) throw new ContractError('MODEL_OPERATION_NOT_FOUND', 'Operation has already ended or is absent; query configuration state')
    controller.abort()
    return { cancellation_requested: true }
  }
  private async operation<T>(operationId: string | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const id = operationId ?? randomUUID()
    if (this.operations.has(id)) throw new ContractError('MODEL_OPERATION_BUSY', 'Operation ID is still in use')
    if (this.operations.size >= defaults.queues.model_pending_app) throw new ModelError('MODEL_QUEUE_FULL')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    this.operations.set(id, controller)
    try {
      const value = await run(signal)
      if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      return value
    } catch (error) {
      if (controller.signal.aborted || this.lifetime.signal.aborted) throw new ModelError('MODEL_CANCELLED')
      throw error
    } finally { this.operations.delete(id) }
  }
  async probe(input: unknown): Promise<unknown> {
    assertContract<HostModelRequest>('host_model_request', input, diagnosticContext('model.probe', 'host_input', 'stop'))
    if (input.type !== 'model.probe') throw new ContractError('INVALID_REQUEST', 'Expected model.probe')
    endpoint(input.base_url, 'models'); this.checkKey(input.api_key)
    // This connection-only request creates no model configuration or enabled role.
    return this.operation(input.operation_id, signal => this.scheduler.schedule<unknown>('configuration:' + input.operation_id, new URL(input.base_url).origin, signal,
      () => input.include_metadata ? this.adapter.catalogue({ base_url: input.base_url }, input.api_key, signal) : this.adapter.discover({ base_url: input.base_url }, input.api_key, signal)))
  }
  remove(id: string): void {
    this.idle()
    const entry = this.entry(id)
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Related channel is occupied')
    entry.key = ''; this.configurations.delete(id)
    if (id === this.approvalId) this.approvalId = ''
  }
  acquire(id: string, _role: 'main' | 'approval' | 'compaction'): ModelLease {
    this.idle()
    const entry = this.entry(id)
    this.assertCredential(entry)
    entry.locks++
    let released = false
    return { id, revision: entry.revision, config: structuredClone(entry.config), release: () => { if (!released) { released = true; entry.locks-- } } }
  }
  async request(lease: ModelLease, task: string, messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal: AbortSignal, onText?: (text: string) => void, onStart?: () => void, purpose: RequestPurpose = 'main', onRequest?: (link: RequestLink) => void, toolBatch?: import('./adapter').ToolBatchPolicy, toolChoice?: import('./adapter').ModelToolChoice, options?: import('./adapter').StreamOptions): Promise<Completion> {
    const owner = captureExecutionScope(lease.owner, task)
    const requestId = randomUUID()
    const entry = this.entry(lease.id)
    if (entry.revision !== lease.revision) throw new ContractError('CONFIGURATION_CHANGED', 'Configuration changed')
    if (purpose === 'approval' && !capacityPlan(entry.config, messages, tools).fits) {
      throw rejectedContext(entry.config, messages, tools, 'approval-input')
    }
    const record = requestAccounting({ ...lease, config: entry.config }, messages, tools, entry.config.max_output_tokens, purpose, requestId)
    record('reserved')
    let dispatched = false
    try {
      const evidenceId = lease.evidence?.(requestEvidence(messages, requestId, purpose, owner))
      if (evidenceId) onRequest?.({ request_id: requestId, evidence_event_id: evidenceId })
      const result = await this.send(entry, task, signal, inner => {
        onStart?.(); record('dispatched'); dispatched = true
        return this.adapter.complete(entry.config, entry.key, messages, tools, inner, onText, toolBatch, toolChoice, undefined, options)
      }, lease.lane, lease.parallelChannel, purpose === 'summary' || purpose === 'summary_correction')
      record('completed', result.usage ?? null)
      return evidenceId ? { ...result, request_link: { request_id: requestId, evidence_event_id: evidenceId } } : result
    } catch (error) {
      let reason = error instanceof ModelError || error instanceof ContractError ? error.code : 'MODEL_REQUEST_FAILED'
      if (error instanceof ModelError && error.code === 'INVALID_TOOL_ARGUMENTS' && error.inputDiagnostic) {
        const location = /offset (\d+).*line (\d+), column (\d+)/.exec(error.inputDiagnostic)
        if (location) reason += `; outer JSON UTF16 offset=${location[1]} line=${location[2]} column=${location[3]}`
      }
      record(dispatched ? 'unknown' : 'failed', error instanceof ModelError ? error.usage ?? null : null, reason)
      throw error
    }
  }
  private async send<T>(entry: Configuration, task: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>, lane?: ModelLane, parallelChannel?: boolean, exclusive = false): Promise<T> {
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    return this.scheduler.schedule(task, entry.channel, combined, async () => {
      const controller = new AbortController(), abort = () => controller.abort()
      combined.addEventListener('abort', abort, { once: true }); if (combined.aborted) controller.abort()
      const clear = deadline(entry.config.limits?.request_timeout_ms, () => controller.abort(modelRequestDeadline))
      this.allControllers.add(controller)
      try { return await run(controller.signal) }
      catch (error) {
        if (controller.signal.reason !== modelRequestDeadline) throw error
        const modelError = error instanceof ModelError ? error : undefined
        if (combined.aborted) throw new ModelError('MODEL_CANCELLED', modelError?.partial, false, modelError?.usage)
        if (modelError && modelError.code !== 'MODEL_CANCELLED') throw modelError
        throw new ModelError('MODEL_TIMEOUT', modelError?.partial, false, modelError?.usage)
      }
      finally { clear(); combined.removeEventListener('abort', abort); this.allControllers.delete(controller) }
    }, lane, parallelChannel, exclusive)
  }
  async discover(id: string, operationId?: string, metadata = false): Promise<unknown> {
    this.idle()
    const entry = this.entry(id); entry.locks++
    if (entry.credentialMissing) { entry.locks--; throw new ContractError('CREDENTIAL_REQUIRED', 'Credential was deleted; enter a new credential') }
    try { return await this.operation(operationId, signal => this.send<unknown>(entry, 'configuration:' + id, signal, inner => metadata ? this.adapter.catalogue(entry.config, entry.key, inner) : this.adapter.discover(entry.config, entry.key, inner))) }
    finally { entry.locks-- }
  }
  async testConnection(id: string, operationId?: string): Promise<ConnectionTest> {
    this.idle()
    const entry = this.entry(id)
    this.assertCredential(entry)
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied')
    entry.locks++
    try {
      await this.operation(operationId, testSignal => this.send(entry, 'configuration:' + id, testSignal, signal => this.adapter.testConnection(entry.config, entry.key, signal)))
      return entry.connectionTest = { status: 'connected' }
    } catch (error) {
      if (error instanceof ModelError && error.code !== 'MODEL_CANCELLED') entry.connectionTest = { status: 'failed', code: error.code }
      throw error
    } finally { entry.locks-- }
  }
  async testCapabilities(id: string, operationId?: string): Promise<CapabilityReport> {
    this.idle()
    const entry = this.entry(id)
    this.assertCredential(entry)
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Model configuration is occupied')
    entry.locks++
    try {
      const report = await this.operation(operationId, async signal => {
        const errors: CapabilityReport['errors'] = {}
        const request = (messages: ChatMessage[], tools?: ToolDefinition[], schema?: object) => this.send(entry, 'configuration:' + id, signal, inner =>
          this.adapter.complete(entry.config, entry.key, messages, tools, inner, undefined, 'legacy', undefined, schema))
        const check = async (name: keyof typeof errors, sample: () => Promise<boolean>) => {
          try {
            if (await sample()) return true
            errors[name] = 'MODEL_SAMPLE_MISMATCH'
          } catch (error) {
            if (signal.aborted || error instanceof ModelError && error.code === 'MODEL_CANCELLED') throw error
            if (!(error instanceof ModelError || error instanceof SyntaxError)) throw error
            errors[name] = error instanceof ModelError ? error.code : 'MODEL_SAMPLE_MISMATCH'
          }
          return false
        }
        const stream = await check('stream', async () => {
          const reply = await request([{ role: 'user', content: 'Reply with exactly PLIUNA_OK.' }])
          return !reply.calls.length && reply.text.trim() === 'PLIUNA_OK'
        })
        const tools = !stream ? null : await check('tools', async () => {
          const messages: ChatMessage[] = [{ role: 'user', content: 'Call list once with {"kind":"capability"}. Then reply with only the code from the tool result.' }]
          const first = await request(messages, [{ type: 'function', function: { name: 'list', description: 'Synthetic capability check', parameters: {
            type: 'object', properties: { kind: { type: 'string', enum: ['capability'] } }, required: ['kind'], additionalProperties: false } } }])
          const call = first.calls[0]
          if (first.calls.length !== 1 || call?.function.name !== 'list' || JSON.stringify(JSON.parse(call.function.arguments)) !== '{"kind":"capability"}') return false
          const code = randomUUID().slice(0, 8)
          const reply = await request([...messages, { role: 'assistant', content: first.text || null, tool_calls: first.calls }, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ code }) }])
          return !reply.calls.length && reply.text.trim() === code
        })
        const structured_output = !stream ? null : await check('structured_output', async () => {
          const result = randomUUID()
          const reply = await request([{ role: 'user', content: 'Return a JSON object matching the supplied schema.' }], undefined,
            { type: 'object', properties: { result: { type: 'string', enum: [result] } }, required: ['result'], additionalProperties: false })
          return !reply.calls.length && JSON.stringify(JSON.parse(reply.text)) === JSON.stringify({ result })
        })
        return { stream, tools, structured_output, errors, tested_at: new Date().toISOString() }
      })
      if (entry.remembered) await this.persist(new Map(this.configurations).set(id, { ...entry, capabilities: report }))
      entry.capabilities = report
      return structuredClone(report)
    } finally { entry.locks-- }
  }
  // Compatibility for callers that explicitly request the legacy capability sample.
  async test(id: string, role: 'main' | 'approval' | 'compaction', operationId?: string): Promise<unknown> {
    this.idle()
    const entry = this.entry(id)
    if (entry.credentialMissing) throw new ContractError('CREDENTIAL_REQUIRED', 'Credential was deleted; enter a new credential')
    if (entry.locks) throw new ContractError('CONFIGURATION_BUSY', 'Role validation cannot change while the model is occupied')
    entry.locks++
    const messages: ChatMessage[] = role === 'main' ? [{ role: 'user', content: 'Synthetic capability test only. First call list exactly once with {"kind":"capability"}. After receiving the synthetic tool result reply PLIUNA_OK, with no further tools. Do not perform any business operation.' }] : role === 'compaction' ? [{ role: 'user', content: 'Synthetic compaction format test only. Summarize this synthetic goal in plain text: continue the synthetic task. Do not use tools.' }] : [{ role: 'user', content: 'Synthetic approval format test only. Return exactly {"decision":"escalate","reason":"synthetic test"} with no tools or other text.' }]
    const tools: ToolDefinition[] | undefined = role === 'main' ? modelTools : undefined
    let invalidated = false
    try {
      const unverified = new Set(entry.roles); unverified.delete(role)
      if (entry.remembered) await this.persist(new Map(this.configurations).set(id, { ...entry, roles: unverified }))
      entry.roles = unverified
      invalidated = true
      await this.operation(operationId, async testSignal => {
      let corrected = false
      const sample = async (stage: string, initial: ChatMessage[], offered: ToolDefinition[] | undefined, instruction: string, validate: (result: Completion) => InputIssue[]): Promise<Completion> => {
        let input = initial
        for (;;) {
          if (testSignal.aborted) throw new ModelError('MODEL_CANCELLED')
          if (!capacityPlan(entry.config, input, offered).fits) throw new ModelError('CONTEXT_BUDGET_EXCEEDED')
          let problems: InputIssue[]
          try {
            const result = await this.send(entry, 'configuration:' + id, testSignal, signal => this.adapter.complete(entry.config, entry.key, input, offered, signal))
            problems = validate(result)
            if (!problems.length) return result
          } catch (error) {
            if (!(error instanceof ModelError) || !error.formatDiagnostic || !(rejectedTools(error) || error.formatDiagnostic.layer === 'tool_batch')) throw error
            problems = offered ? error.formatDiagnostic.issues : [noToolsIssue()]
          }
          const diagnostic = inputDiagnostic(diagnosticContext(`sample.${role}.${stage}`, 'model_result', 'resubmit_sample_stage'), problems)
          if (corrected) throw new ModelError(role === 'main' ? 'MAIN_CAPABILITY_TEST_FAILED' : 'ROLE_FORMAT_TEST_FAILED', false, false, undefined, undefined, diagnostic)
          corrected = true
          input = [...initial, correctionFeedback(diagnostic, instruction)]
        }
      }
      if (role === 'main') {
        const result = await sample('list', messages, tools, 'Call list exactly once with {"kind":"capability"} and no other arguments.', completion => {
          const call = completion.calls[0]
          if (completion.calls.length !== 1 || call?.function.name !== 'list') return [issue('EXPECTED_TOOL', '/tool_calls', 'Exactly one list call', 'Call list once with {"kind":"capability"}.')]
          let args: unknown
          try { args = JSON.parse(call.function.arguments) } catch { return [jsonIssue(call.function.arguments, '/tool_calls/0/function/arguments', 'A JSON object encoded as a string')] }
          return args && typeof args === 'object' && 'kind' in args && args.kind === 'capability' && Object.keys(args).length === 1 ? [] : [issue('INVALID_ARGUMENTS', '/tool_calls/0/function/arguments', '{"kind":"capability"}', 'Set kind to capability and omit every other field.')]
        })
        const call = result.calls[0]!
        const followup: ChatMessage[] = [...messages, { role: 'assistant', content: result.text || null, tool_calls: result.calls }, { role: 'tool', tool_call_id: call.id, content: '{"synthetic":true,"items":[]}' }]
        await sample('final', followup, undefined, 'Reply PLIUNA_OK without calling any tool.', completion => completion.calls.length ? [noToolsIssue()] : completion.text.trim() ? [] : [issue('EMPTY_RESULT', '', 'A nonempty final reply', 'Reply PLIUNA_OK without calling a tool.')])
      } else await sample('result', messages, undefined, role === 'approval'
        ? 'Return exactly {"decision":"escalate","reason":"synthetic test"} as bare JSON, without tools or other text.'
        : 'Return only a nonempty plain-text summary of the synthetic goal, without tools.', completion => {
        if (completion.calls.length) return [noToolsIssue()]
        if (role === 'compaction') return completion.text.trim() ? [] : [issue('EMPTY_RESULT', '', 'A nonempty synthetic summary', 'Summarize the synthetic goal in plain text.')]
        const evaluation = approvalInput(completion)
        return 'issues' in evaluation ? evaluation.issues : evaluation.decision === 'escalate' ? [] : [issue('INVALID_DECISION', '/decision', 'escalate', 'Use the exact synthetic decision escalate.')]
      })
      if (testSignal.aborted) throw new ModelError('MODEL_CANCELLED')
      })
      const roles = new Set(entry.roles); roles.add(role)
      if (entry.remembered) await this.persist(new Map(this.configurations).set(id, { ...entry, roles }))
      entry.roles = roles
      return { id, role, enabled: true, scope: 'synthetic sample only; not model quality assurance' }
    } catch (e) { if (invalidated) entry.roles.delete(role); if (e instanceof ModelError || e instanceof ContractError) throw e; throw new ModelError('ROLE_FORMAT_TEST_FAILED') }
    finally { entry.locks-- }
  }
  close(): void { this.lifetime.abort(); for (const c of this.allControllers) c.abort(); for (const e of this.configurations.values()) e.key = ''; this.configurations.clear(); for (const channel of this.channelConfigurations.values()) channel.key = null; this.channelConfigurations.clear() }
}
