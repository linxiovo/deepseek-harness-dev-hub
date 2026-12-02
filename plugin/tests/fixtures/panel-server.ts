/**
 * Typed fake management API server for panel tests. Implements every route in `src/app/api.ts` and records any
 * undeclared query parameter or body mismatch in `server.misuse`, which `usePanelServer` asserts is empty after each test.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { z } from 'zod'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Api, ApiResponse, RouteParams } from '../../src/app/api.ts'
import type { CreateProjectInput, CreateProjectResult, OnboardingView, ProjectView, ProjectsView, RuntimeView,
  SelectProjectResult } from '../../src/app/installation-api.ts'
import type { RuntimeModeView } from '../../src/app/runtime-mode.ts'
import type { AttentionSummary } from '../../src/app/scoped-attention.ts'
import type { PlanGraphView } from '../../src/app/views/plans.ts'
import { SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInPart, builtInParts, composePrompt, composeSkill, defaultPrompts,
  environmentSection, policySection, promptParts, SPLITTER_SKILL_KEY } from '../../src/app/prompts.ts'
import type { DroppedReply, HistoryView, Problem, PromptsView, SetupView, SourceStatusRow, SourceView, StateView, ThreadPageView,
  ThreadRow, TicketPageView,
  TicketRow, TicketStage,
  TriggerRow } from '../../src/client/api.ts'
import { SETUP_FIELDS } from '../../src/deployment.ts'
import { developmentModelsReady, effectiveRunLimits, EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema } from '../../src/policy.ts'
import { SetupError, type SetupCode } from '../../src/setup.ts'
import { feishuChannel } from '../../src/sources/feishu-trigger.ts'
import { githubChannel } from '../../src/sources/github-trigger.ts'
import { feishuKind } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import type { Health } from '../../src/sources/host.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import { developmentModels, testDeployment } from './deployment.ts'

export const MEMBER = 'ou_alice'
const ALLOWED: Record<string, { id: string; name?: string }[]> = { feishu: [{ id: MEMBER, name: 'Alice' }], github: [{ id: 'alice' }] }
type Actor = TriggerRow['actor']
/** Resolve an actor display label using the fixture policy's allowed list or the source kind's unnamed fallback. */
export function actor(source: string, id: string, human = true): Actor {
  if (!id) return { source, id }
  const entry = ALLOWED[source]?.find(item => item.id.toLowerCase() === id.toLowerCase())
  const unnamed = source === 'feishu' ? feishuKind.policy?.unnamed : undefined
  const name = entry ? entry.name || entry.id : unnamed ? undefined : id
  return { source, id, name: name ? { zh: name, en: name } : human ? unnamed!.person : unnamed!.bot }
}
type TicketFields = Omit<TicketRow, 'stage' | 'action'>
const TICKET = {
  id: 't1', title: '修复回归', state: 'open', actions: { retry: false, stop: true }, strength: 'explicit', ended: undefined,
  attention: undefined, assignments: 1, inputs: 2, undelivered: 0, deliveryError: undefined, sessionId: 'worker-t1', directory: '/w/t1',
  summary: 'working on it', createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-23T00:00:00Z',
  threads: [{ key: 'github:42', source: 'github', title: '#42 Fix login', url: 'https://github.com/acme/widgets/pull/42',
    facts: { number: { value: '#42' }, ci: { label: { zh: 'CI 失败', en: 'CI failed' }, value: '1', problem: true } } }],
} satisfies TicketFields
export const ticketSummary = (fields: Partial<TicketFields> = {}, stage: TicketStage = { stage: 'working' }): TicketRow =>
  ({ ...TICKET, ...fields, ...stage })
export const threadSummary = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  key: 'feishu:oc_1:om_root', source: 'feishu', title: '这个文案好奇怪', stage: 'subscribed', latest: undefined, lastAt: '2026-09-23T00:00:00Z',
  createdAt: '2026-09-22T00:00:00Z', subscriptions: 1, tickets: [{ id: 't1', title: '修复回归', state: 'open' }], evaluating: undefined,
  pending: 0, pollError: undefined, url: undefined, facts: { chat: { value: '团队群' } }, ...fields,
})
type TriggerFields = Partial<Omit<TriggerRow, 'disposition' | 'actions'>> & { disposition?: Partial<TriggerRow['disposition']> }
/** Build a trigger row on the default thread and compute `actions.requeue` using the host's eligibility rules. */
export function trigger(id: string, at: string, { disposition, ...fields }: TriggerFields = {}): TriggerRow {
  const row = { id, source: 'feishu', actor: actor('feishu', MEMBER), human: true, at, text: `message ${id}`, preview: `message ${id}`,
    url: undefined, threads: ['feishu:oc_1:om_root'], ...fields,
    disposition: { queued: false, evaluating: false, delivered: false, filtered: undefined, fanout: [], handbacks: [], decision: undefined,
      ...disposition } }
  return { ...row, actions: { requeue: requeueable(row) } }
}
const requeueable = ({ human, disposition: d }: Pick<TriggerRow, 'human' | 'disposition'>) => human && !d.queued && !d.evaluating
  && (!!d.filtered || d.decision?.outcome === 'unavailable' || d.delivered || (d.fanout.length > 0 && !d.decision))
type SearchItem = ApiResponse<'GET search'>['items'][number]
export function found(id: string, at: string, { threadTitle, filtered,
  ...fields }: TriggerFields & { threadTitle?: string; filtered?: string } = {}): SearchItem {
  const { text: _text, ...result } = trigger(id, at, fields)
  return filtered === undefined ? { ...result, threadTitle } : { ...result, threadTitle: undefined, filtered }
}
export const promptVersion = (revision: number, config: PromptsView['current']['config']): PromptsView['current'] =>
  ({ revision, previousRevision: revision ? revision - 1 : null, savedAt: '', source: 'panel', config })
/** Build a dropped outbound reply fixture (`feishu` replies to `oc_1`/`om_root`; `github` comments on PR #42). */
export const droppedReply = (id: string, hoursAgo: number, source: 'feishu' | 'github', reason: DroppedReply['dropped']['reason'],
  { ticket, thread }: { ticket?: DroppedReply['ticket']; thread?: false } = {}): DroppedReply => ({
  id, preview: `Reply ${id}`, kind: 'reply',
  channel: source === 'feishu' ? feishuChannel('oc_1', 'om_root') : githubChannel(42),
  dropped: { at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), reason }, ...ticket ? { ticket } : {},
  ...thread === false ? {} : { thread: source === 'feishu' ? 'feishu:oc_1:om_root' : 'github:42' },
})
const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString()
export const problemOf = (code: SetupCode, values: Record<string, string> = {}) => new SetupError(code, values).problem
// The kinds' configurations differ, and the fake reads them only as the records the views carry.
const KINDS = [feishuKind, githubKind] as unknown as SourceKind[]
export const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10,
  admissionContextTimeoutMs: 15000 }

/** Installation management views; while absent the installation routes answer `installationUnavailable` as an older host does. */
export interface InstallationState {
  onboarding: OnboardingView
  projects: ProjectsView
  runtime: RuntimeView
  mode?: RuntimeModeView
}
type Settings = ReturnType<typeof SettingsSchema.parse>
export interface PanelServer {
  projectId?: string
  installation?: InstallationState
  /** Answers `POST onboarding/github/verify`; the default accepts the given CLI. */
  verifyGithub?: (cli: string) => OnboardingView
  /** Answers `POST projects`; the default registers the project and mounts it. */
  createProject?: (input: CreateProjectInput) => CreateProjectResult | Refusal
  /** Answers `POST projects/:projectId/select`; the default marks the project active. */
  selectProject?: (projectId: string) => SelectProjectResult | Refusal
  /** Plan graphs the plan routes answer; while absent they keep refusing with `noProject`. */
  plans?: PlanAnswer[]
  /** Plan ids whose detail read refuses, as a project with one unreadable plan would. */
  failPlans?: string[]
  /** Node details by `<planId>/<nodeId>`; with plans set, an absent node answers `unknownPlanNode`. */
  planNodes?: Record<string, ApiResponse<'GET plans/:id/nodes/:nodeId'>>
  /** Delivery evidence by Ticket id; with plans set, an absent Ticket answers `unknownTicket`. */
  deliveryChecks?: Record<string, ApiResponse<'GET tickets/:id/delivery-check'>>
  /** Ticket meters by Ticket id; an absent Ticket answers 404. */
  ticketMeters?: Record<string, ApiResponse<'GET tickets/:id/meter'>>
  /** Answers `GET doc-tree`; while absent it keeps refusing with `noProject`. */
  docs?: (query: { path?: string; ticketId?: string }) => ApiResponse<'GET doc-tree'> | Refusal
  /** The mounted project's native conversation view; while absent the route answers `installationUnavailable`. */
  conversation?: ApiResponse<'GET project/conversation'>
  /** The project-scoped attention the rail reads; the default has nothing running and nobody waiting. */
  attention?: AttentionSummary
  joined?: Record<string, string>; joining?: Record<string, string>
  joinError?: string
  settings: Settings; revisions: Record<string, number>
  prompts: PromptsView
  tickets: { open: TicketRow[]; ended: TicketRow[] }; ticketDetails: Record<string, TicketPageView>
  planDeliveries: Record<string, ApiResponse<'GET plans/:id/delivery'>>
  planArtifacts: Record<string, ArrayBuffer>
  threads: ThreadRow[]
  threadPages: (key: string, query: { before?: string; around?: string }) => ThreadPageView | undefined
  /** Session meter views keyed by Session id; an id absent here is answered as a missing Session. */
  meters: Record<string, ApiResponse<'GET sessions/:id/meter'>>
  person: TicketRow[]; search: Pick<ApiResponse<'GET search'>, 'items' | 'threads'>; history: HistoryView
  requests: { path: string; method: string; body?: unknown }[]
  /** Requests with undeclared query params or invalid body presence; asserted empty after each test. */
  misuse: string[]
  queued: Set<string>
  searching?: (query: string) => Promise<void>
  setup: SetupView
  health: Record<string, Health>
  /** When true, all API requests return an empty 404 to simulate the host plugin being stopped. */
  down: boolean
  /** Count of responses not yet consumed by the client. */
  pending: number
  form?: ConfigForm<Record<string, unknown>> | undefined
  opened: string[]
  dropped: DroppedReply[]
  failing: Extract<Problem, { kind: 'outgoing' }>['outgoing'][]
}
export let server: PanelServer

function resolved() {
  const accounts = server.setup.accounts
  return accounts ? testDeployment({ repository: accounts.repository, github: { cli: '/bin/false', login: accounts.agent, noreply: '' },
    ...accounts.feishu ? { feishu: { cli: '/bin/false', ...accounts.feishu } } : { feishu: undefined } }) : undefined
}
/** Default source health: paused during setup; Feishu defaults to `socket closed` unless overridden or paused by setup. */
function healthOf(name: string): Health {
  if (server.setup.problem) return { state: 'paused', detail: 'Waiting for setup', code: 'setupPending' }
  if (server.health[name]) return server.health[name]
  if (name !== 'feishu') return { state: 'ready', detail: '' }
  return server.setup.feishuProblem ? { state: 'paused', detail: server.setup.feishuProblem.detail } : { state: 'error',
    detail: 'socket closed' }
}
const problemOf_ = (id: string) => [server.setup.problem, server.setup.feishuProblem].find(item => item?.place === id) ?? undefined
function sourceSettings(): SourceView[] {
  return KINDS.map(kind => {
    const config = kind.schema.parse(server.settings.sources[kind.kind]?.config ?? {})
    const problem = problemOf_(kind.kind)
    const { admission: _admission, ...part } = server.settings.policy.sources[kind.kind] ?? { allowed: [], admission: {} }
    const sync = kind.policy?.sync && { label: kind.policy.sync.label, ready: kind.policy.sync.ready(kind.policy.schema.parse(part)),
      health: server.health[`sync:${kind.kind}`] }
    const policy = kind.policy && { fields: kind.policy.fields, explicit: kind.policy.explicit, ...kind.policy.rows
      ? { rows: kind.policy.rows(config) } : {}, ...sync ? { sync } : {} }
    return { id: kind.kind, kind: kind.kind, title: kind.title, description: kind.description, installed: true,
      value: { enabled: server.settings.sources[kind.kind]?.enabled ?? true, config },
        revision: server.revisions[`source:${kind.kind}`] ?? 0,
      restarts: SETUP_FIELDS[kind.kind] ?? [], fields: kind.fields, facts: kind.facts?.(resolved()) ?? {},
      labels: kind.kind === 'feishu' ? { oc_team: '团队群', oc_other: '另一个群', ...server.joined } : {}, ...problem ? { problem } : {},
      ...policy ? { policy } : {} }
  })
}
function sourceStatuses(): SourceStatusRow[] {
  return KINDS.map(kind => {
    const enabled = server.settings.sources[kind.kind]?.enabled ?? true
    const health = kind.health.map(name => ({ name, ...healthOf(name) }))
    const problem = problemOf_(kind.kind)
    const state = !enabled ? 'off' : problem || health.some(item => item.state === 'error') ? 'error' : server.setup.problem ? 'setup'
      : health.some(item => item.state === 'starting') ? 'starting' : health.some(item => item.state === 'paused') ? 'paused' : 'ready'
    const feishu = kind.kind === 'feishu'
    return { id: kind.kind, title: kind.title, installed: true, enabled, state, health, ...problem ? { problem } : {},
      stats: { received: feishu ? 12 : 0, filtered: feishu ? 2 : 0, lastAt: '2026-09-23T00:00:00Z' },
      filtered: feishu ? [] : [{ id: 'e9', at: '2026-09-23T00:02:00Z', actor: actor('github', 'someone'), preview: 'looks wrong',
        reason: { code: 'source_disabled' } }],
      dropped: server.dropped.filter(item => item.channel.source === kind.kind && item.dropped.at >= dayAgo()) }
  })
}
const stateView = (): StateView => {
  // An installation fixture mounts the project its runtime reports, so `GET state` and `GET runtime` never disagree.
  const projectId = server.projectId ?? server.installation?.runtime.projectId ?? undefined
  return {
    setup: server.setup, load: { running: server.setup.problem ? 0 : 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers },
    masterId: server.prompts.masterId, paused: server.settings.paused, ...(projectId ? { projectId } : {}),
    // The panel does not read health; the service script does.
    health: {},
  }
}
const settingsView = (): ApiResponse<'GET settings'> => ({
  policyVersion: 'abcdef1234567890',
  runLimitConfiguration: effectiveRunLimits(server.settings.executor),
  blocks: { policy: { value: server.settings.policy, revision: server.revisions.policy ?? 0 },
    eval: { value: server.settings.eval, revision: server.revisions.eval ?? 0 },
    executor: { value: server.settings.executor, revision: server.revisions.executor ?? 0 } },
  sources: sourceSettings(),
  environment: { root: '/srv/dsh-superagent/work', variables: [
    { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录',
      en: 'The ticket directory' } },
      { key: 'DSH_SUPERAGENT_NAME', description: { zh: '工单短名', en: 'Short name' } },
      { key: 'DSH_SUPERAGENT_REPOSITORY', description: { zh: '执行器确认的本地仓库规范绝对路径，不是 GitHub 仓库名',
        en: 'Canonical absolute path to the executor-selected local repository, not the GitHub repository name' } },
      { key: 'DSH_SUPERAGENT_BASE_REF', description: { zh: '创建工单工作树时解析的明确 Git 基准引用',
        en: 'Explicit Git base ref resolved for this ticket worktree' } },
      { key: 'DSH_SUPERAGENT_BASE_SHA', description: { zh: '该基准引用解析出的完整、固定 Git 提交 ID',
        en: 'Full pinned Git commit ID resolved from the base ref; use this immutable commit for preparation' } },
      { key: 'DSH_SUPERAGENT_BRANCH', description: { zh: '此工单唯一的 Git 分支名', en: 'Git branch reserved for this ticket worktree' } }] },
    { owner: 'github', enabled: false, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库',
      en: 'Repository' } }] }] },
})
const overviewView = (): ApiResponse<'GET overview'> => {
  const { problem, feishuProblem } = server.setup
  const setup = problem ?? feishuProblem
  return {
    problems: [...setup ? [{ kind: 'setup' as const, ...setup }] : [],
      ...KINDS.some(kind => server.settings.sources[kind.kind]?.enabled !== false) ? [] : [{ kind: 'no-source' as const }],
      ...feishuProblem || server.settings.sources.feishu?.enabled === false ? [] : [{ kind: 'source-error' as const, source: { id: 'feishu',
        title: { zh: '飞书', en: 'Feishu' },
        health: { name: 'feishu', state: 'error' as const, detail: 'socket closed' } } }],
      ...server.threads.filter(thread => thread.evaluating && thread.evaluating.deadline < new Date().toISOString())
        .map(thread => ({ kind: 'eval-overdue' as const, thread })),
      { kind: 'eval-unavailable' as const, decisionId: 'u1', thread: threadSummary(), reason: [{ code: 'timeout' }], triggerId: 'e3' },
      ...server.settings.paused ? [{ kind: 'executor-paused' as const }] : [],
      // As on the host, every entry in error that is not a Source's own, a Policy sync, or the individually listed unavailable Evals is a runtime-error.
      ...Object.entries(server.health).filter(([name, item]) => item.state === 'error' && !KINDS.some(kind => kind.health.includes(name))
        && !name.startsWith('sync:') && name !== 'evals')
        .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
      ...Object.values(server.settings.policy.sources).some(part => part.allowed.length) ? [] : [{ kind: 'no-allowed' as const }],
      ...server.failing.map(outgoing => ({ kind: 'outgoing' as const, outgoing }))],
    person: server.person, executor: { running: 2, queued: 0, maxWorkers: server.settings.executor.maxWorkers, idle: 1 },
    flow: { received: 12, filtered: 2, triggers: 10, judged: 5, accepted: 1, evaluating: 0,
      dropped: server.dropped.filter(item => item.dropped.at >= dayAgo()).length },
    policyVersion: 'abcdef1234567890',
  }
}
export const acceptDecision = (): NonNullable<TicketPageView['decision']> => ({ id: 'd1', kind: 'accept', outcome: 'accept',
  reason: [{ code: 'explicitRouted' }], at: '2026-09-22T00:00:00Z', strength: 'explicit', ticketId: undefined,
  triggerIds: ['e1'], thread: 'feishu:oc_1:om_root', rules: [], preview: '@bot 修一下', ticketTitle: undefined })
const ticketDetail = (): TicketPageView => ({
  ...ticketSummary(), paused: false, decision: acceptDecision(), threads: [threadSummary()],
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: actor('feishu', MEMBER), scope: '修复登录页回归' },
  basis: { facts: [{ name: 'sender', value: 'Alice' }, { name: 'addressed', value: 'mention' }], legacy: false },
  environment: [{ key: 'DSH_SUPERAGENT_DIR', value: '/w/t1', description: { zh: '执行目录', en: 'Directory' }, owner: 'executor' },
    { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '', description: { zh: '编号', en: 'Number' }, owner: 'github' }],
  channels: [{ source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } },
    { source: 'github', url: 'https://github.com/acme/widgets/issues/42', label: { zh: 'GitHub #42', en: 'GitHub #42' } }],
  assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-22T00:00:00Z',
    startedAt: '2026-09-22T00:01:00Z',
    report: { state: 'progress', summary: 'working', at: '2026-09-22T00:02:00Z' } }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: false,
    trigger: { id: 'e2', actor: actor('feishu', MEMBER), human: true, preview: '顺便改标题', thread: 'feishu:oc_1:om_root' } },
  { id: 'i2', kind: 'policy-changed', at: '2026-09-22T00:04:00Z', delivered: true, from: 'aaaaaaaaaaaaaaaa', to: 'bbbbbbbbbbbbbbbb' }],
})
function threadPage(key: string, { before, around }: { before?: string; around?: string }): ThreadPageView | undefined {
  if (key !== threadSummary().key) return undefined
  const base = { ...threadSummary(), tickets: [ticketSummary()], correlated: [{ key: 'github:42', title: 'PR 42' }], decisions: [],
    url: 'https://example.test/thread', context: [] }
  const decision = { id: 'd1', outcome: 'accept' as const, reason: [{ code: 'said', values: { text: 'x' } }], ticketId: 't1' }
  if (before === 'cursor-1' || around === 'e1') return { ...base, timeline: [trigger('e1', '2026-09-20T00:00:00Z',
    { disposition: { decision } })], earlier: null }
  return { ...base, earlier: 'cursor-1', timeline: [trigger('e3', '2026-09-23T00:00:00Z', { disposition: { fanout: ['t1'] } }),
    trigger('e4', '2026-09-23T00:01:00Z', { disposition: { filtered: { code: 'not_a_member' } } })] }
}
/** A main-Session meter: the host's estimate of the current window and the cumulative usage settled from its events. */
const meterView = (id: string): ApiResponse<'GET sessions/:id/meter'> => {
  const range = { from: 1, through: 42 }
  return { session_id: id, inherited_events: 0, cursor: 42,
    context: { model: 'default', provider: 'host', capacity_tokens: 128_000, occupied_tokens: 34_000, quality: 'estimated',
      source: 'dsh-token-meter', sampled_at: '2026-09-23T00:00:00Z', range, last_input_tokens: 30_000,
      last_input_at: '2026-09-23T00:00:00Z', last_input_range: range, stale: false },
    usage: { input_tokens: 12_000, cache_read_tokens: 3_000, cache_write_tokens: 1_000, output_tokens: 1_500, reasoning_tokens: 200,
      known_components_total_tokens: 17_500, reported_total_tokens: 17_500, reported_total_calls: 6, total_complete: true,
      counted_calls: 6, missing: [], in_flight: null, range, sampled_at: '2026-09-23T00:00:00Z', source: 'session-events',
      quality: 'measured', billing_status: 'not-final' } }
}
function initial(): PanelServer {
  const settings = SettingsSchema.parse({
    policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' },
      github: { allowed: [{ id: 'alice' }] } },
      rules: [{ id: 'copy', name: '文案修改', enabled: true, instruction: '修正明确的文案错误' }] },
    sources: { feishu: { enabled: true, config: { cli: 'lark-bot', chats: [{ chatId: 'oc_team', listen: 'mentions' }],
      directMessages: true } },
      github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent' } } },
    executor: { ...developmentModels, blockedCommands: ['gh-personal'] },
  })
  const ended = ticketSummary({ id: 't0', title: '旧工单', state: 'ended', actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'human', reason: 'Human asked to stop', outcome: 'stopped' } }, { stage: 'ended' })
  const reply = { source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } }
  const defaults = { revision: 0, previousRevision: null, savedAt: '', source: 'defaults' }
  return {
    health: {}, down: false, pending: 0, opened: [], requests: [], misuse: [], queued: new Set(), dropped: [], failing: [],
    setup: { machine: MACHINE, problem: null, feishuProblem: null,
      accounts: { repository: 'acme/widgets', agent: 'agent-bot', feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot',
        name: 'Widgets Bot' } } },
    settings, revisions: { policy: 3, eval: 1, executor: 0 },
    prompts: { masterId: 'master', sections: TEAM_SECTIONS, skillName: SKILL_NAME.source, builtin: ['feishu', 'github'],
      skillPrefix: SKILL_PREFIX, revision: 0, current: { ...defaults, config: defaultPrompts() },
      effective: { ...defaults, config: defaultPrompts() }, shownState: 'active',
      admissionRules: settings.policy.rules,
      defaults: defaultPrompts(), parts: Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) })),
      defaultChanged: [], revisions: [{ ...defaults, changed: [], state: 'active' }], sessions: [], notificationPending: false, next_offset: null },
    tickets: { open: [ticketSummary()], ended: [ended] }, ticketDetails: { t1: ticketDetail() },
    planDeliveries: {}, planArtifacts: {},
    threads: [threadSummary()], threadPages: threadPage, meters: { master: meterView('master') },
    person: [ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' }, note: { text: '需要确认按钮颜色', error: false }, reply },
      { stage: 'person', action: 'answer' }),
      ticketSummary({ id: 't4', title: '截图工具', actions: { retry: true, stop: true }, sessionId: 'worker-t4',
        summary: 'LlmError: no adapter registered for provider "provider-a"',
        note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }, { stage: 'person', action: 'failed' })],
    search: { items: [], threads: [] },
    history: { current: 3, policyVersion: 'abcdef1234567890', items: [
      { revision: 4, savedAt: '2026-09-23T00:00:00Z', source: 'panel', policyVersion: '9876543210fedcba', policyChanged: true, notified: [],
        block: 'source:feishu',
        changes: [{ code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_team'] }] },
      { revision: 3, savedAt: '2026-09-22T00:00:00Z', source: 'panel', policyVersion: 'abcdef1234567890', policyChanged: true,
        notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
        changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceField', source: 'feishu', field: 'directMessages',
          from: true, to: false },
          { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_other', 'oc_new'] }] }] },
  }
}

/** What `GET plans/:id` answers: the graph without its prompt context, with its node edges. */
type PlanAnswer = Omit<PlanGraphView, 'context'> & { edges: { from: string; to: string }[] }
type PlanNodeAnswer = PlanAnswer['nodes'][number]
/**
 * The host's selection of `GET plans/:id` (see `src/app/http.ts`): focused nodes and their direct prerequisites unless `view=all`,
 * then the role, then one edge per prerequisite whose two ends are visible. Totals and summary keep describing the whole Plan.
 */
function selectPlan(plan: PlanAnswer, view: string | undefined, role: string | undefined): PlanAnswer {
  const focus = new Set<string>()
  if (view !== 'all') for (const node of plan.nodes) if (node.focused) { focus.add(node.id); for (const id of node.blockedBy) focus.add(id) }
  const nodes = plan.nodes.filter(node => (view === 'all' || focus.has(node.id)) && (!role || node.role === role))
  const visible = new Set(nodes.map(node => node.id))
  return { ...plan, nodes, edges: nodes.flatMap(node => node.blockedBy.filter(id => visible.has(id)).map(from => ({ from, to: node.id }))) }
}
/** One Plan node as the graph returns it; unspecified, it waits on nothing and is not in focus. */
export const planNode = (id: string, fields: Partial<PlanNodeAnswer> = {}): PlanNodeAnswer => ({ id, featureId: 'feature', title: id,
  role: 'backend', acceptance: [1], demonstration: `${id} works`, blockedBy: [], status: 'waiting-for-slot', action: 'waiting-for-slot',
  focused: false, ...fields })
export const IDENTITY = { id: 42, login: 'hub-user', noreply: 'hub-user@users.noreply.github.com' }
export const projectView = (fields: Partial<ProjectView> = {}): ProjectView =>
  ({ id: 'p1', repository: 'acme/widgets', workspace: '/work/widgets', hubSessionId: 'hub-1', ...fields })
/** An installation that passed onboarding and has one mounted project. */
export function installationState(overrides: Partial<InstallationState> = {}): InstallationState {
  const project = projectView()
  return {
    onboarding: { status: 'ready', identity: IDENTITY },
    projects: { activeProjectId: project.id, projects: [project] },
    runtime: { mode: 'desktop', status: 'ready', reason: null, projectId: project.id, resumedFrom: null },
    mode: { mode: 'desktop', revision: 'a'.repeat(64), writable: false },
    ...overrides,
  }
}
/** One registered plan with explicit per-role stats and summary counts. */
export function planGraph({ id = 'plan-a', backend = { total: 0, delivered: 0 }, frontend = { total: 0, delivered: 0 },
  running = 0, awaitingHuman = 0, status = 'in-progress', nodes = [], goal = '' }: {
  id?: string; backend?: { total: number; delivered: number }; frontend?: { total: number; delivered: number }
  running?: number; awaitingHuman?: number; status?: PlanGraphView['summary']['status']; nodes?: PlanNodeAnswer[]; goal?: string
} = {}): PlanAnswer {
  return { id, handoffId: `h-${id}`, specId: `s-${id}`, status: 'registered', features: [], nodes, revision: 1, goal,
    frontier: [], stats: { backend, frontend }, edges: [], backendCount: backend.total, frontendCount: frontend.total,
    summary: { status, running, awaitingHuman } }
}

/** A refusal response carrying the host's HTTP status code and JSON error body. Returned by route handlers when a request is rejected. */
export class Refusal { constructor(readonly status: 400 | 404 | 409 | 500, readonly body: Record<string, unknown>) {} }
const refuse = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => new Refusal(status, { error, ...more })
/** A route refusal a test returns from an installation hook, with the host's status and error code. */
export const refusal = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => refuse(status, error, more)
type Query<K extends keyof Api> = Api[K] extends { query?: infer Q } ? keyof NonNullable<Q> & string : never
type Body<K extends keyof Api> = Api[K] extends { body: infer B } ? B : undefined
interface Request<K extends keyof Api> { params: RouteParams<K>; query: Partial<Record<Query<K>, string>>; body: Body<K> }
type Answer<K extends keyof Api> = (ApiResponse<K> extends Blob ? ArrayBuffer : ApiResponse<K>) | Refusal
type Route<K extends keyof Api> = { query?: readonly Query<K>[]; answer: (request: Request<K>) => Answer<K> | Promise<Answer<K>> }
  & (Api[K] extends { body: unknown } ? { body: true } : { body?: never })
const page = <T>(items: T[]) => ({ items, total: items.length, next_offset: null })
const ticketOf = (id: string) =>
  [...server.tickets.open, ...server.person, ...server.tickets.ended].find(ticket => ticket.id === id) ?? server.ticketDetails[id]
const SourceSave = z.object({ enabled: z.boolean(), config: z.unknown() })
const installationUnavailable = () => refuse(404, 'Installation management is not available.', { code: 'installationUnavailable' })
const noProject = () => refuse(409, 'No managed project is mounted.', { code: 'noProject' })

const stagedPromptConfigs = new WeakMap<PanelServer, Map<number, PromptsView['current']['config']>>()

const ROUTES: { [K in keyof Api]: Route<K> } = {
  'GET runtime': { answer: () => server.installation?.runtime ?? installationUnavailable() },
  'GET runtime/mode': { answer: () => server.installation?.mode ?? installationUnavailable() },
  'PUT runtime/mode': { body: true, answer: installationUnavailable },
  'GET onboarding': { answer: () => {
    const installation = server.installation
    if (!installation) return installationUnavailable()
    const view = installation.onboarding
    if (view.status !== 'ready' && view.status !== 'models-required') return view
    // As on the host, readiness includes both development models, so saving them ends the step.
    const { backendModel, frontendModel } = server.settings.executor
    const missing: ('backend' | 'frontend')[] = []
    if (!backendModel) missing.push('backend')
    if (!frontendModel) missing.push('frontend')
    return missing.length ? { status: 'models-required', identity: view.identity, missing } : { status: 'ready', identity: view.identity }
  } },
  'POST onboarding/github/verify': { body: true, answer: ({ body }) => {
    const installation = server.installation
    if (!installation) return installationUnavailable()
    const answer = server.verifyGithub?.(body.cli) ?? { status: 'ready' as const, identity: IDENTITY }
    // A refused candidate leaves the saved identity alone, as on the host.
    if (answer.status !== 'blocked') installation.onboarding = answer
    return answer
  } },
  'GET projects': { answer: () => server.installation?.projects ?? installationUnavailable() },
  'POST projects': { body: true, answer: ({ body }) => {
    const installation = server.installation
    if (!installation) return installationUnavailable()
    if (server.createProject) return server.createProject(body)
    const project = projectView({ id: `p${installation.projects.projects.length + 1}`, repository: body.repository,
      workspace: body.workspace })
    installation.projects = { activeProjectId: project.id, projects: [...installation.projects.projects, project] }
    installation.runtime = { ...installation.runtime, projectId: project.id, status: 'ready', reason: null }
    return { project, reused: false, restarting: false }
  } },
  'POST projects/:projectId/select': { answer: ({ params }) => {
    const installation = server.installation
    if (!installation) return installationUnavailable()
    if (server.selectProject) return server.selectProject(params.projectId)
    const project = installation.projects.projects.find(item => item.id === params.projectId)
    if (!project) return refuse(404, 'Project not found.', { code: 'projectNotFound' })
    installation.projects = { ...installation.projects, activeProjectId: project.id }
    installation.runtime = { ...installation.runtime, projectId: project.id, status: 'ready', reason: null }
    return { project, restarting: false }
  } },
  'POST hub/rotate': { answer: installationUnavailable },
  'GET hub/conversation': { query: ['sessionId'], answer: installationUnavailable },
  'GET project/conversation': { answer: () => server.conversation ?? installationUnavailable() },
  'GET topic-binding': { answer: installationUnavailable },
  'POST topic-binding': { body: true, answer: installationUnavailable },
  'POST topic-binding/unbind': { answer: installationUnavailable },
  'POST settings-confirmations': { body: true, answer: installationUnavailable },
  'GET settings-confirmations/:id': { answer: installationUnavailable },
  'POST settings-confirmations/:id/approve': { body: true, answer: installationUnavailable },
  'GET attention/summary': { query: ['planId'], answer: () => server.installation
    ? server.attention ?? { planId: null, running: 0, awaitingHuman: 0, message: '', actions: [] } : installationUnavailable() },
  'GET attention/credentials/:id': { answer: installationUnavailable },
  'POST attention/credentials/:id/verify': { body: true, answer: installationUnavailable },
  'GET plans': { query: ['offset', 'limit'], answer: ({ query }) => {
    if (!server.plans) return noProject()
    const offset = Number(query.offset ?? 0), limit = Number(query.limit ?? 20)
    const items = server.plans.slice(offset, offset + limit).map(plan => ({ id: plan.id, handoffId: plan.handoffId, specId: plan.specId }))
    return { items, total: server.plans.length, next_offset: offset + limit < server.plans.length ? offset + limit : null }
  } },
  'GET plans/:id': { query: ['view', 'role'], answer: ({ params, query }) => {
    if (!server.plans) return noProject()
    if (server.failPlans?.includes(params.id)) return refuse(500, 'The plan could not be read.')
    const plan = server.plans.find(item => item.id === params.id)
    return plan ? selectPlan(plan, query.view, query.role) : refuse(404, 'Unknown plan', { code: 'unknownPlan' })
  } },
  'GET plans/:id/nodes/:nodeId': { answer: ({ params }) => !server.plans ? noProject()
    : server.planNodes?.[`${params.id}/${params.nodeId}`] ?? refuse(404, `Unknown Plan node ${params.id}/${params.nodeId}`,
      { code: 'unknownPlanNode', values: { id: params.id, node: params.nodeId } }) },
  'GET tickets/:id/delivery-check': { answer: ({ params }) => server.deliveryChecks?.[params.id]
    ?? (server.plans ? refuse(404, 'Unknown ticket', { code: 'unknownTicket' }) : noProject()) },
  'GET tickets/:id/actions/:commit': { answer: noProject },
  'GET doc-tree': { query: ['path', 'ticketId'], answer: ({ query }) => server.docs?.(query) ?? noProject() },
  'GET state': { answer: stateView },
  'GET overview': { answer: overviewView },
  'GET search': { query: ['q'], answer: async ({ query }) => {
    const q = query.q ?? ''
    await server.searching?.(q)
    return { tickets: [], threads: server.search.threads, items: server.search.items.filter(item => item.preview.includes(q)) }
  } },
  'GET sources': { answer: sourceStatuses },
  'GET settings': { answer: settingsView },
  'POST sources/:id/labels': { answer: () => {
    // Label refresh failures come from the bot CLI and are returned verbatim.
    if (server.joinError) return refuse(500, server.joinError)
    const added = Object.values(server.joining ?? {}); server.joined = { ...server.joined, ...server.joining }; server.joining = undefined
    return { added }
  } },
  'GET threads': { query: ['filter', 'offset', 'limit'], answer: () => page(server.threads) },
  'GET threads/:key': { query: ['limit', 'before', 'around'], answer: ({ params, query }) => {
    const found = server.threadPages(params.key, query)
    if (!found) return refuse(404, 'Thread not found')
    // A Trigger sent to Eval again is queued and cannot be requeued.
    const queued = (item: TriggerRow) => ({ ...item, disposition: { ...item.disposition, queued: true }, actions: { requeue: false } })
    return { ...found, timeline: found.timeline.map(item => server.queued.has(item.id) ? queued(item) : item) }
  } },
  'POST threads/:key/unsubscribe': { answer: ({ params }) => {
    const removed = server.threads.length > 0
    server.threads = []
    return { removed, thread: params.key, context_delivery: 'injected' }
  } },
  'POST triggers/:id/requeue': { answer: ({ params }) => { server.queued.add(params.id); return { queued: true } } },
  'GET decisions': { query: ['kind', 'window', 'offset', 'limit'], answer: ({ query }) =>
    ({ items: query.kind === 'ignore' ? [] : [acceptDecision()], next_offset: null }) },
  'POST decisions/:id/dismiss': { answer: ({ params }) => params.id === 'u1' ? { dismissed: true } : refuse(404,
    'Unavailable Eval not found') },
  'GET tickets': { query: ['state', 'offset', 'limit'], answer: ({ query }) => page(server.tickets[query.state === 'ended' ? 'ended'
    : 'open']) },
  'GET tickets/:id': { answer: ({ params }) => server.ticketDetails[params.id] ?? refuse(404, 'Ticket not found') },
  'POST tickets/:id/retry': { answer: ({ params }) => {
    const ticket = ticketOf(params.id)
    if (!ticket) return refuse(404, 'Ticket not found')
    return ticket.actions.retry ? { retried: true } : refuse(400, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed',
      { code: 'notRetryable', values: {} })
  } },
  'POST tickets/:id/stop': { answer: ({ params }) => {
    if (!ticketOf(params.id)) return refuse(404, 'Ticket not found')
    server.tickets.open = []; server.person = server.person.filter(ticket => ticket.id !== params.id)
    return { stopped: true }
  } },
  'POST executor/pause': { body: true, answer: ({ body }) => {
    server.settings = { ...server.settings, paused: body.paused }
    server.revisions.pause = (server.revisions.pause ?? 0) + 1
    return { paused: body.paused }
  } },
  'PUT settings/:block': { body: true, answer: ({ params: { block }, body }) => {
    const source = block.startsWith('source:') ? KINDS.find(kind => `source:${kind.kind}` === block) : undefined
    if (!['policy', 'eval', 'executor'].includes(block) && !source) return block.startsWith('source:') ? refuse(404, 'Source not found')
      : refuse(400, 'Invalid settings: block')
    if (body.revision !== (server.revisions[block] ?? 0)) return refuse(409, 'Settings changed. Reload before saving.')
    let restarting = false
    const oldPolicy = server.settings.policy
    if (block === 'policy') server.settings = { ...server.settings, policy: PolicyConfigSchema.parse(body.value) }
    else if (block === 'executor') {
      const executor = ExecutorConfigSchema.parse(body.value)
      if (!developmentModelsReady(executor)) return refuse(400, 'Configure both backend and frontend development models before starting work.',
        { code: 'developmentModelsRequired' })
      server.settings = { ...server.settings, executor }
    }
    else if (block === 'eval') server.settings = { ...server.settings, eval: EvalConfigSchema.parse(body.value) }
    else if (source) {
      const { enabled, config: value } = SourceSave.parse(body.value)
      const config = source.schema.parse(value)
      // As on the server, a changed CLI that fails its check refuses the save with the setup problem.
      if (config.cli === 'lark-broken') {
        const refused = new SetupError('feishuCliFailed', { output: 'lark-cli: app secret missing' })
        return refuse(400, refused.message, { setup: refused.problem })
      }
      restarting = (config.cli ?? '') !== (server.settings.sources[source.kind]?.config.cli ?? '')
      server.settings = { ...server.settings, sources: { ...server.settings.sources, [source.kind]: { enabled, config } } }
    }
    server.revisions[block] = (server.revisions[block] ?? 0) + 1
    return { saved: true, restarting, revision: server.revisions[block], policy_changed: server.settings.policy !== oldPolicy,
      context_delivery: restarting ? 'pending' : 'injected' }
  } },
  'GET policy/history': { answer: () => server.history },
  'POST policy-sync/:id': { answer: ({ params }) => ({ policy: server.settings.policy.sources[params.id] }) },
  'POST setup/check': { answer: () => ({ restarting: true }) },
  'GET models': { answer: () => ({ default: { provider: 'host', model: 'default' }, routableProviders: [], failures: [],
    groups: [{ id: 'worker-provider', name: 'Worker provider', models: [{ id: 'worker-model', name: 'Worker model',
      reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }] }) },
  'GET sessions/:id/meter': { answer: ({ params }) => server.meters[params.id] ?? refuse(404, 'Session not found') },
  'GET tickets/:id/meter': { answer: ({ params }) => server.ticketMeters?.[params.id] ?? refuse(404, 'Ticket meter not available in the panel fixture') },
  'GET plans/:id/meter': { answer: () => refuse(404, 'Plan meter not available in the panel fixture') },
  'GET plans/:id/delivery': { answer: ({ params }) => server.planDeliveries[params.id] ?? refuse(404, 'Plan not found') },
  'GET plans/:id/artifact': { answer: ({ params }) => server.planArtifacts[params.id] ?? refuse(404, 'Plan artifact not found') },
  'GET project/meter': { answer: () => refuse(404, 'Project meter not available in the panel fixture') },
  'GET project/inspection': { query: ['offset', 'limit'], answer: () => refuse(409, 'Select a project before starting work.', { code: 'noProject' }) },
  'POST project/inspection/:id/repair': { body: true, answer: () => refuse(409, 'Select a project before starting work.', { code: 'noProject' }) },
  'GET project/run-limits': { answer: () => refuse(404, 'Project run limits not available in the panel fixture') },
  'GET tickets/:id/run-limits': { answer: () => refuse(404, 'Ticket run limits not available in the panel fixture') },
  'GET prompts': { query: ['revision', 'offset'], answer: ({ query }) => {
    const view = server.prompts
    if (query.revision === undefined || Number(query.revision) === view.revision) return view
    const record = view.revisions.find(item => item.revision === Number(query.revision))
    const config = record && stagedPromptConfigs.get(server)?.get(record.revision)
    if (!record || !config) return refuse(404, 'Prompt revision not found')
    return { ...view, current: { ...record, config }, shownState: record.state }
  } },
  'PUT prompts': { body: true, answer: ({ body }) => {
    const { revision } = server.prompts
    if (body.baseRevision !== revision) return refuse(409,
      `Prompt version changed to ${revision}; compare the latest version before saving`)
    if (typeof body.maintenanceTicketId !== 'string' || !body.maintenanceTicketId.trim()) return refuse(400, 'Maintenance Ticket ID required')
    const { overrides = {}, ...config } = body.config as PromptsView['current']['config']
    for (const [part, override] of Object.entries(overrides)) {
      if (!builtInPart(part)) return refuse(400, 'refused', { code: 'unknownPromptPart', values: { part } })
      const missing = (builtInPart(part)?.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) return refuse(400, 'refused', { code: 'promptPlaceholders', values: { part, placeholders: missing.join(', ') } })
    }
    const candidateRevision = Math.max(revision, ...server.prompts.revisions.map(item => item.revision)) + 1
    const candidate = promptVersion(candidateRevision, Object.keys(overrides).length ? { ...config, overrides } : config)
    let staged = stagedPromptConfigs.get(server)
    if (!staged) stagedPromptConfigs.set(server, staged = new Map())
    staged.set(candidateRevision, candidate.config)
    const { config: _config, ...record } = candidate
    server.prompts.revisions.unshift({ ...record, changed: [], state: 'pending' })
    return { revision: candidateRevision, effect: 'pending-review' }
  } },
  'POST prompts/preview': { body: true, answer: ({ body }) => {
    const skills = [...server.setup.accounts?.feishu ? ['feishu'] : [], 'github', ...Object.keys(body.skills), SPLITTER_SKILL_KEY].map(name => [name,
      composeSkill(body, name)])
    // The generated parts from their templates, without variables or rules.
    const environment = environmentSection(body, []), policy = policySection(SettingsSchema.parse({ policy: { rules: [] } }), body)
    return { parts: { orchestrator: promptParts(body, 'orchestrator', environment, policy),
      worker: promptParts(body, 'worker', environment), planner: promptParts(body, 'planner'), splitter: promptParts(body, 'splitter') },
      skills: Object.fromEntries(skills),
      orchestrator: composePrompt(body, 'orchestrator'), worker: composePrompt(body, 'worker'),
      planner: composePrompt(body, 'planner'), splitter: composePrompt(body, 'splitter'), scope: '' }
  } },
}

function match(method: string, segments: string[]) {
  for (const key of Object.keys(ROUTES) as (keyof Api)[]) {
    const [verb, path] = key.split(' ') as [string, string]
    const pattern = path.split('/')
    if (verb !== method || pattern.length !== segments.length || !pattern.every((part, index) => part.startsWith(':')
      || part === segments[index])) continue
    return { key, params: Object.fromEntries(pattern.flatMap((part, index) => part.startsWith(':') ? [[part.slice(1),
      decodeURIComponent(segments[index]!)]] : [])) }
  }
  return undefined
}
async function run<K extends keyof Api>(key: K, params: Record<string, string>, query: URLSearchParams, body: unknown): Promise<Answer<K>> {
  const route: Route<K> = ROUTES[key]
  const read: readonly string[] = route.query ?? []
  for (const name of query.keys()) if (!read.includes(name)) server.misuse.push(`${key} with the query parameter ${name}`)
  if ((body !== undefined) !== !!route.body) server.misuse.push(`${key} ${body === undefined ? 'without' : 'with'} a body`)
  const values: Partial<Record<Query<K>, string>> = {}
  for (const name of route.query ?? []) { const value = query.get(name); if (value !== null) values[name] = value }
  return route.answer({ params: params as RouteParams<K>, query: values, body: body as Body<K> })
}
/**
 * Response wrapper that increments `server.pending` when constructed and decrements it when `.text()`, `.json()` or `.blob()` consumes it.
 * Requests held back by `server.searching` are not constructed until `searching` resolves, so they do not count as pending early.
 */
class Reply extends Response {
  constructor(value: unknown, status: number) {
    const binary = value instanceof ArrayBuffer
    super(binary ? value : JSON.stringify(value), { status,
      headers: { 'content-type': binary ? 'application/octet-stream' : 'application/json' } })
    server.pending++
  }
  override async text() { server.pending--; return super.text() }
  override async json() { server.pending--; return super.json() }
  override async blob() { server.pending--; return super.blob() }
}

export function usePanelServer(cleanup: () => void) {
  beforeEach(() => {
    sessionStorage.clear()
    server = initial()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (server.down) return new Response(null, { status: 404 })
      const address = new URL(url, 'http://127.0.0.1:3082')
      const path = address.pathname.replace('/orchestrator/api/', '')
      const method = init?.method ?? 'GET'
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      server.requests.push({ path: decodeURIComponent(`${path}${address.search}`), method, ...body === undefined ? {} : { body } })
      const route = match(method, path.split('/'))
      if (!route) return new Reply({ error: 'Unknown operation' }, 404)
      const answer = await run(route.key, route.params, address.searchParams, body)
      return answer instanceof Refusal ? new Reply(answer.body, answer.status) : new Reply(answer, 200)
    }))
  })
  afterEach(() => {
    try { expect(server.misuse).toEqual([]) }
    finally { cleanup(); vi.unstubAllGlobals() }
  })
}

type Ops = Parameters<ConfigForm<Record<string, unknown>>['mutate']>[0]
/** Fake DSH host configuration form that records mutations and optionally applies them to its snapshot. */
export function fakeForm(writable = true, accept = true) {
  const listeners = new Set<() => void>()
  let snapshot: ConfigFormSnapshot<Record<string, unknown>> = { status: 'ready', value: { ...MACHINE }, base: undefined, user: undefined,
    revision: 1, writable }
  const notify = () => { for (const listener of listeners) listener() }
  const mutations: { ops: Ops; revision: number | undefined }[] = []
  const form: ConfigForm<Record<string, unknown>> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      if (!accept || revision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) { if (op.op === 'set') value[op.path[0]!] = op.value; else delete value[op.path[0]!] }
      snapshot = { ...snapshot, value, revision: snapshot.revision! + 1 }
      notify()
      return true
    },
    set: async () => false, unset: async () => false,
  }
  const publish = (patch: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => { snapshot = { ...snapshot, ...patch }; notify() }
  return { form, mutations, publish }
}
