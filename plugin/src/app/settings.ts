/** Block-scoped settings validation, optimistic concurrency saves, processing pause control, and source policy synchronization. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { UserError, type EngineForSettings } from '../core/index.ts'
import { developmentModelsReady, EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema, policyEffects, policyVersion } from '../policy.ts'
import type { Settings as SettingsValue, SettingsBlock, SettingsOrigin, SettingsSave } from '../policy.ts'
import type { ConfirmableChange } from '../confirmed-settings.ts'
import type { FeishuConfig } from '../sources/feishu.ts'
import type { SourceHost } from '../sources/host.ts'
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { githubKind, type GithubConfig } from '../sources/github.ts'
import { InstallationError } from './installation-api.ts'
import { resolveRoleModel } from './role-models.ts'
import { changedPaths, settingsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import { setupChanged, type Setup } from './setup.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

/** Receipt for a version-checked settings block save; a no-op can retain its revision. */
export interface SettingsSaveResult {
  saved: true
  revision: number
  policy_changed: boolean
  restarting: boolean
  context_delivery: 'injected' | 'pending'
}

/**
 * Indicates an optimistic concurrency conflict when saving or syncing a settings block against a stale revision.
 * Thrown by `Settings.save` and `Settings.sync` and translated into an HTTP 409 response by the management routes.
 */
export class SettingsConflict extends Error {}

/** Bind only a complete configured set; a later settings change cannot replace it. */
export function bindRequiredChecks(store: Pick<Store, 'get' | 'set'>, ticketId: string, required: GithubConfig['requiredChecks']): void {
  if (!required.length || required.some(check => !check.workflowId)) return
  const binding = KV.plans.requiredChecks(ticketId)
  if (!store.get(binding)) store.set(binding, required)
}
const now = (): string => new Date().toISOString()
/** Executor settings that control shell execution paths, repository identity, pinned base selection, prepare commands, and command shims. */
const environment = ({ executor }: SettingsValue) => JSON.stringify([executor.directory, executor.repository, executor.baseRef, executor.prepare, executor.blockedCommands])
const runLimitFingerprint = ({ executor }: SettingsValue) => JSON.stringify([executor.maxWorkers, executor.runLimits])
const projectModelFields = ['backendModel', 'frontendModel', 'lightweightModel'] as const
const changedModel = (before: unknown, after: unknown): boolean => JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)
const inspectionFingerprint = ({ executor }: SettingsValue) => JSON.stringify([executor.idleInspection ?? null, executor.lightweightModel ?? null,
  executor.idleInspection ? [executor.baseRef, executor.runLimits?.projectTokens ?? null] : null])

/** Schema parser, settings merger, and non-panel origin guard for one settings block kind. */
interface Block {
  parse(value: unknown, sources: SourceRegistry, id: string): unknown
  merge(settings: SettingsValue, value: unknown, id: string): SettingsValue
  guard?(current: SettingsValue, candidate: SettingsValue, origin: SettingsOrigin, sources: SourceRegistry, id: string): void
}
const BLOCKS: Record<'policy' | 'eval' | 'executor' | 'source', Block> = {
  policy: {
    parse: (value, sources) => {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: sources.validatePolicy(policy.sources) }
    },
    merge: (settings, value) => ({ ...settings, policy: value as SettingsValue['policy'] }),
    guard: (current, candidate, origin) => {
      if (JSON.stringify(current.policy.rules) !== JSON.stringify(candidate.policy.rules))
        throw new UserError('ruleMaintenanceRequired')
      if (origin === 'tool' && JSON.stringify(current.policy) !== JSON.stringify(candidate.policy))
        throw new UserError('panelOnlyPolicy')
    },
  },
  eval: { parse: value => EvalConfigSchema.parse(value), merge: (settings, value) => ({ ...settings, eval: value as SettingsValue['eval'] }),
    guard: (current, candidate, origin) => {
      if (origin !== 'panel' && current.eval.mode !== candidate.eval.mode) throw new UserError('panelOnlyPolicy')
    } },
  executor: {
    parse: value => ExecutorConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, executor: value as SettingsValue['executor'] }),
    guard: (current, candidate, origin) => {
      if (origin === 'panel') return
      if (projectModelFields.some(field => changedModel(current.executor[field], candidate.executor[field])))
        throw new UserError('panelOnlyModelRouting')
      if (runLimitFingerprint(current) !== runLimitFingerprint(candidate)) throw new UserError('panelOnlyRunLimits')
      if (inspectionFingerprint(current) !== inspectionFingerprint(candidate)) throw new UserError('panelOnlyRunLimits')
      if (environment(current) !== environment(candidate)) throw new UserError('panelOnlyEnvironment')
    },
  },
  source: {
    parse: (value, sources, id) => sources.validate(id, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value)),
    merge: (settings, value, id) => ({ ...settings, sources: { ...settings.sources, [id]: value as SettingsValue['sources'][string] } }),
    // Only the management panel may switch source accounts.
    guard: (current, candidate, origin, sources, id) => {
      if (origin === 'panel') return
      if (setupChanged(current, candidate)) throw new UserError('panelOnlyAccounts')
      if (id === 'feishu') {
        const scope = (settings: SettingsValue) => {
          const source = sources.instance<FeishuConfig>(id, settings)
          if (!source) return null
          const { directMessages, otherChats, chats } = source.config
          return [source.enabled, directMessages, otherChats, chats.map(({ chatId, listen }) => [chatId, listen]).sort()]
        }
        if (JSON.stringify(scope(current)) !== JSON.stringify(scope(candidate))) throw new UserError('panelOnlyListenScope')
      }
      if (JSON.stringify(current.sources.github?.config.requiredChecks ?? []) !==
          JSON.stringify(candidate.sources.github?.config.requiredChecks ?? [])) throw new UserError('panelOnlyRequiredChecks')
    },
  },
}

/** Host dependencies used by `Settings`. */
export interface SettingsHost {
  readonly store: Pick<Store, 'settings' | 'saveSettings' | 'blockRevision' | 'atomic' | 'afterCommit' | 'tickets' | 'get' | 'set'>
  readonly sources: SourceRegistry
  /** Notified when a settings save changes the policy version. */
  readonly engine: EngineForSettings
  /** Health board where each source's policy sync reports under `sync:<id>`. */
  readonly health: Pick<HealthBoard, 'claim'>
  /** DSH Cordis context used to validate and resolve role models. */
  readonly context: Context
  readonly lifetime: AbortSignal
  /** Session manager through which the main Session is notified of saved settings. */
  readonly sessions: Pick<Sessions, 'notify' | 'delivery'>
  /** Source host passed to source kinds' policy syncs and label refreshes. */
  readonly sourceHost: SourceHost
  /** Setup state, account/command checks, and restart trigger when setup-read fields change. */
  readonly setup: Pick<Setup, 'configured' | 'checkAccounts' | 'blockCommands' | 'restart'>
  validate?(before: SettingsValue, after: SettingsValue): void
  /** Reconcile live admission only after an executor run-limit change commits. */
  runLimitsChanged?(): void
  /** Revoke the old inspection intent in the same transaction as the operator's change. */
  inspectionChanged?(): void
  /** Triggers an immediate pass so work newly allowed by a settings save runs right away. */
  requestPass(): void
}

/**
 * Validates and persists block-scoped settings in `Store`, enforces origin guards, and manages source policy synchronization and label refreshes.
 * `Runtime`, management HTTP routes, and main-Session tools read and save settings through it.
 * Notifies `Engine` when the policy version changes, notifies the main Session via `Sessions`, and triggers `Setup` restarts or `Passes` runs when saved settings take effect.
 * Tracks per-source synchronization status in `HealthBoard` and retries failed syncs with exponential backoff.
 */
export class Settings {
  /** Per-source `sync:<id>` health entries, claimed lazily on each source's first policy sync. */
  private readonly syncs = new Map<string, HealthEntry>()
  /** Pending exponential-backoff retry timer and last wait duration (ms) per source after a failed sync. */
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout>; wait: number }>()
  constructor(private readonly host: SettingsHost) {
    host.lifetime.addEventListener('abort', () => { for (const { timer } of this.retries.values()) clearTimeout(timer) }, { once: true })
  }
  /** Schedule exponential backoff retries (1 minute up to 1 hour) after a failed source sync, or clear pending retries on success. */
  private retrySync(id: string, failed: boolean): void {
    const previous = this.retries.get(id)
    if (previous) clearTimeout(previous.timer)
    this.retries.delete(id)
    if (!failed || this.host.lifetime.aborted) return
    const wait = previous ? Math.min(previous.wait * 2, 3_600_000) : 60_000
    const timer = setTimeout(() => { this.sync(id).catch(() => { /* sync() records its failure in health. */ }) }, wait)
    timer.unref?.()
    this.retries.set(id, { timer, wait })
  }
  private syncHealth(id: string): HealthEntry {
    let entry = this.syncs.get(id)
    if (!entry) this.syncs.set(id, entry = this.host.health.claim(`sync:${id}`))
    return entry
  }
  /** Returns the current validated settings from `Store`. */
  current(): SettingsValue { return this.host.store.settings() }
  /**
   * Returns an overview of all settings blocks with their current block revisions: full values for `pause`, `eval`, and
   * `executor`; rule summaries and allowed-sender counts for `policy`; and instance status switches for `sources` (with `read: 'settings/<block>'` paths for full block reads).
   */
  view() {
    const { store, sources } = this.host
    const settings = store.settings(), revision = (block: SettingsSave) => store.blockRevision(block)
    const { rules, sources: parts } = settings.policy
    return { revision: store.get(KV.settings.revision) ?? 0,
      pause: { revision: revision('pause'), value: { paused: settings.paused } },
      eval: { revision: revision('eval'), value: settings.eval },
      executor: { revision: revision('executor'), value: settings.executor },
      policy: { revision: revision('policy'), rules: rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        allowed: Object.fromEntries(Object.entries(parts).map(([id, part]) => [id, part.allowed.length])), read: 'settings/policy' },
      sources: sources.instances(settings).map(({ id, kind, enabled, installed }) =>
        ({ id, kind, enabled, installed, revision: revision(`source:${id}`), read: `settings/source:${id}` })) }
  }
  /**
   * Returns one settings block as accepted by `save` (`policy`, `eval`, `executor`, `pause` holding `{ paused }`, or
   * `source:<id>` holding `{ enabled, config }`) along with its current block revision.
   * @throws UserError (`unknownBlock`) when no such settings block exists.
   */
  block(block: string): { block: string; revision: number; value: unknown } {
    const { store, sources } = this.host
    const settings = store.settings(), id = block.startsWith('source:') ? block.slice('source:'.length) : undefined
    const instance = id === undefined ? undefined : sources.instances(settings).find(item => item.id === id)
    const value = block === 'pause' ? { paused: settings.paused } : block === 'policy' || block === 'eval' || block === 'executor' ? settings[block]
      : instance ? { enabled: instance.enabled, config: instance.config } : undefined
    if (value === undefined) throw new UserError('unknownBlock', { block })
    return { block, revision: store.blockRevision(block as SettingsSave), value }
  }
  /**
   * Validates and saves one settings block against its `revision`; a no-op save records no new revision, a changed policy
   * version notifies affected open tickets, and changing a setup-read field (`SETUP_FIELDS`, such as an account CLI) or any
   * change saved while waiting for setup (`!this.host.setup.configured()`) restarts `dsh-superagent` so setup runs again.
   * @param origin - Caller origin; only the panel can change execution environment, concurrency, run limits, and account CLIs. This is a prompt-injection guardrail, not an OS security boundary.
   * @returns Save outcome with the block's current `revision`, whether `policy_changed`, whether `restarting`, and `context_delivery` status (`'injected'` or `'pending'`).
   * @throws SettingsConflict when `block`'s revision changed before or during validation checks.
   * @throws UserError | z.ZodError when `block` is unknown, the source is not installed, `value` is invalid (such as an `executor` block carrying `paused`, which only `pause` sets), a non-panel `origin` changes panel-only fields, or a role-model or account check fails.
   */
  async save(block: SettingsBlock, value: unknown, revision: number, origin: SettingsOrigin, authorize?: () => void): Promise<SettingsSaveResult> {
    const { store, sources, sessions } = this.host
    const stale = () => revision !== store.blockRevision(block)
    if (stale()) throw new SettingsConflict('Settings changed. Reload before saving.')
    const id = block.startsWith('source:') ? block.slice(7) : block
    const kind = block.startsWith('source:') ? 'source' : block
    if (!(kind in BLOCKS)) throw new UserError('unknownBlock', { block })
    const rules = BLOCKS[kind as keyof typeof BLOCKS]
    if (kind === 'source' && !sources.kind(id)) throw new UserError('sourceNotInstalled', { source: id })
    const parsed = rules.parse(value, sources, id)
    const current = store.settings()
    const candidate = rules.merge(current, parsed, id)
    rules.guard?.(current, candidate, origin, sources, id)
    if (block === 'executor' && !developmentModelsReady(candidate.executor)) throw new InstallationError(400, 'developmentModelsRequired')
    this.host.validate?.(current, candidate)
    const routes = block === 'eval' ? [['eval', current.eval.model, candidate.eval.model] as const] : block === 'executor'
      ? (['model', ...projectModelFields] as const).map(field => [`executor.${field}`, current.executor[field], candidate.executor[field]] as const) : []
    for (const [field, previous, model] of routes) if (model && changedModel(previous, model)) {
      try { await resolveRoleModel(this.host.context, model) }
      catch (error) { throw new UserError('modelUnavailable', { block: field, error: error instanceof Error ? error.message : String(error) }) }
    }
    if (setupChanged(current, candidate)) await this.host.setup.checkAccounts(block, candidate)
    authorize?.()
    if (stale()) throw new SettingsConflict('Settings changed during the checks. Reload before saving.')
    // Re-read current settings after async checks in case unrelated blocks were saved concurrently.
    const old = store.settings()
    const settings = rules.merge(old, parsed, id)
    rules.guard?.(old, settings, origin, sources, id)
    this.host.validate?.(old, settings)
    if (JSON.stringify(SettingsSchema.parse(settings)) === JSON.stringify(old)) {
      const delivery = await sessions.delivery(`settings:${block}`)
      return { saved: true, revision: store.blockRevision(block), policy_changed: false, restarting: false, context_delivery: delivery }
    }
    const restarting = setupChanged(old, settings) || !this.host.setup.configured()
    const policyChanged = this.persist(block, origin, old, settings)
    // Rewrite worker command shims immediately when `blockedCommands` changes.
    const blocked = settings.executor.blockedCommands
    const changed = blocked.join(' ') !== old.executor.blockedCommands.join(' ')
    if (changed) await this.host.setup.blockCommands(blocked)
    // When restarting, the notice stays pending until after the restart; `setup.restart()` defers until this call returns.
    const delivery = restarting ? 'pending' : await sessions.delivery(`settings:${block}`)
    if (restarting) this.host.setup.restart()
    else this.host.requestPass()
    return { saved: true, revision: store.blockRevision(block), policy_changed: policyChanged, restarting, context_delivery: delivery }
  }

  /** Apply the single reviewed field inside the decision transaction. These fields require no external setup checks. */
  applyConfirmed(change: ConfirmableChange, origin: 'panel' | 'feishu'): void {
    const { store, sources } = this.host, old = store.settings()
    let settings: SettingsValue, block: 'executor' | 'source:feishu'
    if (change.object === 'feishuChat') {
      block = 'source:feishu'
      const source = sources.instance<FeishuConfig>('feishu', old)
      if (!source?.enabled) throw new UserError('sourceNotInstalled', { source: 'feishu' })
      const chats = [...source.config.chats], index = chats.findIndex(chat => chat.chatId === change.chatId)
      if (index === -1) chats.push({ chatId: change.chatId, listen: change.value })
      else chats[index] = { ...chats[index]!, listen: change.value }
      const value = sources.validate('feishu', { enabled: true, config: { ...source.config, chats } })
      settings = { ...old, sources: { ...old.sources, feishu: value } }
    } else {
      block = 'executor'
      const executor = change.object === 'maxWorkers' ? { ...old.executor, maxWorkers: change.value }
        : { ...old.executor, runLimits: { ...old.executor.runLimits, [change.object]: change.value } }
      settings = { ...old, executor }
    }
    this.host.validate?.(old, settings)
    this.persist(block, origin, old, settings)
    store.afterCommit(() => this.host.requestPass())
  }

  private persist(block: SettingsBlock, origin: SettingsOrigin | 'feishu', old: SettingsValue, candidate: SettingsValue): boolean {
    const { store, engine, sessions } = this.host
    const settings = SettingsSchema.parse(candidate)
    const before = policyVersion(old), after = policyVersion(settings), policyChanged = before !== after
    const scope = (version: SettingsValue) => ({
      scope: (input: { source: string; meta: Record<string, unknown> }) => this.host.sources.scope(input, version) })
    const effects = policyChanged ? policyEffects(store.tickets.open(), old, settings, scope) : new Map()
    store.atomic(() => {
      store.saveSettings(settings, { source: origin, block, policyVersion: after, policyChanged, notified: [...effects.keys()] })
      if (block === 'source:github') {
        const { requiredChecks } = githubKind.schema.parse(settings.sources.github?.config ?? {})
        for (const ticket of store.tickets.open()) if (ticket.plan) bindRequiredChecks(store, ticket.id, requiredChecks)
      }
      if (origin !== 'tool') sessions.notify(...settingsNotice(block, changedPaths(old, settings)))
      if (policyChanged) engine.policyChanged(before, after, effects)
      const inspectionChanged = block === 'executor' && inspectionFingerprint(old) !== inspectionFingerprint(settings)
      if (inspectionChanged) this.host.inspectionChanged?.()
      if (block === 'executor' && this.host.runLimitsChanged && (inspectionChanged || runLimitFingerprint(old) !== runLimitFingerprint(settings))) {
        store.afterCommit(() => this.host.runLimitsChanged?.())
      }
    })
    return policyChanged
  }

  /**
   * Pauses or resumes processing (new evaluations, worker dispatch, and channel delivery, while Sources continue recording
   * Triggers); saved in its own `'pause'` block so concurrent `executor` edits remain valid across it.
   * @returns Whether processing is now paused (`{ paused }`).
   */
  async pause(paused: boolean, origin: SettingsOrigin): Promise<{ paused: boolean }> {
    const { store, sessions } = this.host
    const old = store.settings()
    const next = { ...old, paused }
    this.host.validate?.(old, next)
    if (old.paused === paused) return { paused }
    store.atomic(() => {
      const record = { source: origin, block: 'pause' as const, policyVersion: policyVersion(old), policyChanged: false, notified: [] }
      store.saveSettings(next, record)
      if (origin !== 'tool') sessions.notify(...settingsNotice('pause', ['paused']))
    })
    await sessions.delivery('settings:pause')
    this.host.requestPass()
    return { paused }
  }
  /** Returns the IDs of installed, enabled Sources whose policy section can synchronize now (empty while setup is not configured). */
  syncable(): string[] {
    const { sources } = this.host
    if (!this.host.setup.configured()) return []
    return sources.instances().filter(instance => instance.installed && instance.enabled).flatMap(instance => {
      const sync = sources.kind(instance.id)?.policy?.sync
      const part = sources.policyPart(instance.id)
      return sync && part && sync.ready(part) ? [instance.id] : []
    })
  }
  /**
   * Synchronizes source `id`'s policy section from its external source of truth, saves it as a `'policy'` revision when
   * changed, and records the outcome in the `sync:<id>` health entry (scheduling exponential-backoff retries via `retrySync` on failure).
   * @returns The synchronized policy section for `id`.
   * @throws UserError (`nothingToSync`) when `id` cannot sync now, `SettingsConflict` if the `'policy'` block changed during synchronization, or the underlying sync error on failure.
   */
  async sync(id: string) {
    const { store, sources } = this.host
    if (!this.syncable().includes(id)) throw new UserError('nothingToSync', { source: id })
    const health = this.syncHealth(id)
    try {
      const revision = store.blockRevision('policy')
      const part = await sources.kind(id)!.policy!.sync!.run(this.host.sourceHost, sources.policyPart(id)!, this.host.lifetime)
      if (revision !== store.blockRevision('policy')) throw new SettingsConflict('Policy changed during synchronization. Retry with the current settings.')
      const policy = store.settings().policy
      // Skip saving a new revision when the synced list is unchanged.
      if (JSON.stringify(part) !== JSON.stringify(policy.sources[id])) {
        await this.save('policy', { ...policy, sources: { ...policy.sources, [id]: part } }, revision, 'sync')
      }
      health.set({ state: 'ready', detail: `${part.allowed.length} allowed`, at: now() })
      this.retrySync(id, false)
      return part
    } catch (error) {
      health.set({ state: 'error', detail: String(error), at: now() })
      this.retrySync(id, true)
      throw error
    }
  }
  /**
   * Rereads a Source's display names (such as Feishu chat names) immediately.
   * @returns Sorted display names (`{ added }`) that were not present in the stored label map before this read.
   * @throws UserError (`noLabels`) when the Source has no label refresh; rethrows a failed read, keeping the stored list.
   */
  async refreshLabels(id: string): Promise<{ added: string[] }> {
    const { store, sources } = this.host
    const instance = sources.instance(id)
    const kind = instance && sources.kind(instance.kind)
    if (!kind?.refreshLabels) throw new UserError('noLabels')
    const before = store.get(KV.sources.labels(id)) ?? {}
    const after = await kind.refreshLabels(this.host.sourceHost)
    return { added: Object.entries(after).filter(([key]) => !(key in before)).map(([, name]) => name).sort((a, b) => a.localeCompare(b)) }
  }
}
