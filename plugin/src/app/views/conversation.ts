/** Managed-project status shared by the native conversation and Workspace row contributions. */
import { ticketStage } from '../../core/stage.ts'
import type { ProjectRef } from '../../core/handoff.ts'
import { key } from '../../core/ids.ts'
import type { Ticket } from '../../core/model.ts'
import { workerSessionId } from '../../executor/dsh.ts'
import { effectiveRunLimits, type EffectiveRunLimits } from '../../policy.ts'
import type { Handoffs } from '../handoffs.ts'
import type { RuntimeView } from '../installation-api.ts'
import type { PlanIntegration } from '../plan-integration.ts'
import type { Plans } from '../plans.ts'
import type { RunLimits } from '../run-limits.ts'
import type { CredentialAction } from '../scoped-attention.ts'
import type { Store } from '../store.ts'
import { planGraph, type PlanGraphView, type PlanReadHost } from './plans.ts'

type Stage = 'alignment' | 'planning' | 'clarification' | 'splitting' | 'execution' | 'waiting' | 'paused' | 'listening' | 'starting'
type State = 'running' | 'attention' | 'paused' | 'idle' | 'ended'
type Worker = { sessionId: string; ticketId: string; title: string; state: State; planId?: string; nodeId?: string }
type Quota = { planId?: string; nodeId?: string; title: string; scope: 'project' | 'ticket'; reason: 'exhausted' | 'usage-missing' | 'reserved'; limit: number | null; overridden: boolean }

export interface ProjectConversationView {
  projectId: string
  repository: string
  hubSessionId: string
  stage: Stage
  planId: string | null
  running: number
  awaitingHuman: number
  credentials: CredentialAction[]
  quotas: Quota[]
  workers: Worker[]
  preset: { revision: number; effective: EffectiveRunLimits['effective'] }
}

type Host = PlanReadHost & {
  readonly store: Pick<Store, 'blockRevision' | 'get' | 'settings' | 'tickets'>
  readonly plans: PlanReadHost['plans'] & Pick<Plans, 'list'>
  readonly handoffs: Pick<Handoffs, 'current'>
  readonly planIntegration: Pick<PlanIntegration, 'stage' | 'view'>
  readonly runLimits: Pick<RunLimits, 'forDispatch' | 'view'>
}

function workerState(ticket: Ticket, node: PlanGraphView['nodes'][number] | undefined): State {
  if (ticket.ended) return 'ended'
  switch (node?.action) {
    case 'credential': case 'answer': case 'delivery': case 'review': case 'blocked': case 'failed': return 'attention'
    case 'quota-paused': case 'waiting-for-budget': case 'paused': return 'paused'
    case 'running': return 'running'
  }
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return 'attention'
  return stage.stage === 'working' && stage.action !== 'queued' ? 'running' : 'idle'
}

export function projectConversation(host: Host, { id: projectId, repository }: ProjectRef, mount: RuntimeView, hubSessionId: string): ProjectConversationView {
  const { store, handoffs, plans, attention, planIntegration, runLimits } = host
  const settings = store.settings(), handoff = handoffs.current(projectId), { effective } = effectiveRunLimits(settings.executor)
  const { running, awaitingHuman, actions: credentials } = attention.summary()
  let active: string | undefined, current: PlanGraphView['summary']['status'] | undefined, fallback: string | undefined
  const nodes = new Map<string, PlanGraphView['nodes'][number]>()
  const quotas: Quota[] = []
  for (const { id } of plans.list()) {
    const graph = planGraph(host, id)
    if (!graph) continue
    if (id === handoff?.id) current = graph.summary.status
    if (graph.summary.status === 'in-progress') active ??= id
    if (graph.summary.status !== 'completed') fallback ??= id
    for (const node of graph.nodes) {
      if (node.claim) nodes.set(node.claim.ticketId, node)
      if (node.action !== 'quota-paused' && node.action !== 'waiting-for-budget') continue
      const { limits, block, overridden } = runLimits.forDispatch(node.claim?.ticketId ?? key('plan-ticket', id, node.id), { planId: id, nodeId: node.id, role: node.role })
      if (block) quotas.push({ planId: id, nodeId: node.id, title: node.title, scope: block.scope, reason: block.state,
        limit: block.scope === 'project' ? limits.projectTokens : limits.ticketTokens,
        overridden: block.scope === 'ticket' && overridden === true })
    }
  }
  const budget = runLimits.view()?.budget
  if (budget && (budget.state === 'exhausted' || budget.state === 'usage-missing') && !quotas.some(item => item.scope === 'project')) {
    quotas.push({ title: repository, scope: 'project', reason: budget.state, limit: budget.limitTokens, overridden: false })
  }
  const planId = current === 'in-progress' ? handoff?.id : active ?? (current && handoff?.id) ?? fallback
  const stage: Stage = mount.status === 'starting' ? 'starting'
    : mount.status === 'paused' || settings.paused || current === 'paused' && !active ? 'paused'
    : handoff?.status === 'awaiting' ? 'clarification'
    : handoff?.status === 'confirmed' || handoff?.status === 'planning' ? 'planning'
    : handoff?.status === 'specified' && current === undefined ? 'splitting'
    : active || running ? 'execution'
    : fallback ? 'waiting'
    : planIntegration.stage().stage === 2 ? 'listening' : 'alignment'
  const workers: Worker[] = []
  for (const ticket of store.tickets.list()) {
    const sessionId = ticket.execution?.session ?? (ticket.assignments.some(assignment => assignment.startedAt) ? workerSessionId(ticket.id) : undefined)
    if (sessionId) workers.push({ sessionId, ticketId: ticket.id, title: ticket.title, state: workerState(ticket, nodes.get(ticket.id)),
      ...(ticket.plan && { planId: ticket.plan.planId, nodeId: ticket.plan.nodeId }) })
  }
  return { projectId, repository, hubSessionId, stage, planId: planId ?? null, running, awaitingHuman, credentials, quotas, workers,
    preset: { revision: store.blockRevision('executor'), effective } }
}
