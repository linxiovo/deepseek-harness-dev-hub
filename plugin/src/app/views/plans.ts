/** Plan reads shared by the Hub and the management panel; no dispatch or delivery side effects. */
import { key } from '../../core/ids.ts'
import type { SpecAcceptance } from '../../core/handoff.ts'
import { ticketStage, type TicketStage } from '../../core/stage.ts'
import type { Ticket } from '../../core/model.ts'
import type { PlanMessage } from '../../core/plan.ts'
import { KV } from '../../kv.ts'
import type { PlanIntegration } from '../plan-integration.ts'
import type { PlanStagnation, StagnationView } from '../plan-stagnation.ts'
import type { PlanNodeView, Plans, PlanView } from '../plans.ts'
import type { RunLimits } from '../run-limits.ts'
import type { CredentialAction, ScopedAttention } from '../scoped-attention.ts'
import type { Store } from '../store.ts'
import { ticketExecution } from './records.ts'

export interface PlanReadHost {
  readonly store: Pick<Store, 'get' | 'tickets' | 'settings'>
  readonly plans: Pick<Plans, 'definition' | 'view' | 'node'>
  readonly attention: Pick<ScopedAttention, 'summary' | 'forTicket'>
  readonly stagnation: Pick<PlanStagnation, 'view'>
  readonly planIntegration?: Pick<PlanIntegration, 'view'>
  readonly runLimits?: Pick<RunLimits, 'forDispatch'>
}

type NodeActivity = {
  action: PlanNodeView['status'] | 'answer' | 'credential' | 'delivery' | 'review' | 'queued' | 'launch' | 'resume' | 'idle'
    | 'paused' | 'quota-paused' | 'waiting-for-budget' | 'diagnose' | 'reassigned' | 'stalled'
  blockedReason?: NonNullable<PlanNodeView['waiting_for']> | 'credential' | 'answer' | 'delivery' | 'blocked' | 'failed'
    | 'quota-paused' | 'waiting-for-budget' | 'stalled' | 'invalid-ticket-binding' | 'unverified-delivery'
  focused: boolean
}

type PlanGraphNodeView = PlanNodeView & NodeActivity & {
  attention?: CredentialAction
  recovery?: Pick<StagnationView, 'status' | 'failureId'> & { read: string }
}

type PlanSummary = { status: 'in-progress' | 'waiting' | 'paused' | 'completed'; running: number; awaitingHuman: number }

export interface PlanGraphView extends PlanView {
  nodes: PlanGraphNodeView[]
  backendCount: number
  frontendCount: number
  summary: PlanSummary
}

export interface PlanNodeDetailView extends PlanNodeView, NodeActivity {
  instructions: PlanMessage[]
  criteria: ({ id: string } & SpecAcceptance)[]
  ticketId?: string
  ticketStage?: TicketStage
  execution?: Pick<NonNullable<Ticket['execution']>, 'name' | 'directory' | 'repository' | 'worktree' | 'branch' | 'base'
    | 'session' | 'active_writer'> & { preparation: NonNullable<NonNullable<Ticket['execution']>['preparation']> | { state: 'unverified' } }
  attention?: CredentialAction
  recovery?: StagnationView
}

function claimedTicket(host: PlanReadHost, id: string, node: PlanNodeView): Ticket | undefined {
  const claim = node.claim
  if (!claim || claim.role !== node.role) return undefined
  const ticket = host.store.tickets.get(claim.ticketId), binding = ticket?.plan
  return ticket?.id === claim.ticketId && binding?.planId === id && binding.nodeId === node.id && binding.role === node.role
    && ticket.assignments[0]?.id === claim.assignmentId ? ticket : undefined
}

function nodeActivity(host: PlanReadHost, planId: string, node: PlanNodeView, stage: TicketStage | undefined,
  attention: CredentialAction | undefined, recovery: StagnationView | undefined): NodeActivity {
  if (node.status === 'superseded') return { action: 'superseded', focused: false }
  if (node.claim && !stage) return { action: 'blocked', blockedReason: 'invalid-ticket-binding', focused: false }
  if (node.status === 'delivered') return node.delivery ? { action: 'delivered', focused: false }
    : { action: 'blocked', blockedReason: 'unverified-delivery', focused: false }
  if (attention) return { action: 'credential', blockedReason: 'credential', focused: true }
  if (stage?.stage === 'person' && (stage.action === 'answer' || stage.action === 'delivery')) {
    return { action: stage.action, blockedReason: stage.action, focused: true }
  }
  if (node.paused) return { action: 'paused', blockedReason: 'plan-control', focused: false }
  if (recovery?.status === 'quota-paused' || recovery?.status === 'waiting-for-budget' || recovery?.status === 'stalled') {
    return { action: recovery.status, blockedReason: recovery.status, focused: false }
  }
  if (recovery?.status === 'paused') return { action: 'paused', focused: false }
  if (node.waiting_for) return { action: 'blocked', blockedReason: node.waiting_for, focused: false }
  if (!node.claim && node.status === 'waiting-for-slot' && host.runLimits) {
    const { block } = host.runLimits.forDispatch(key('plan-ticket', planId, node.id), { planId, nodeId: node.id, role: node.role })
    if (block) {
      const action = block.state === 'reserved' ? 'waiting-for-budget' : 'quota-paused'
      return { action, blockedReason: action, focused: false }
    }
  }
  if (node.status === 'awaiting-delivery') return { action: 'awaiting-delivery', focused: true }
  if (node.status === 'failed' || node.status === 'stopped' || stage?.stage === 'ended') {
    return { action: node.status === 'stopped' ? 'stopped' : 'failed', focused: false }
  }
  if (recovery?.status === 'diagnose' || recovery?.status === 'reassigned') return { action: recovery.status, focused: true }
  if (stage?.stage === 'person') return { action: stage.action, focused: stage.action === 'review',
    ...(stage.action === 'blocked' || stage.action === 'failed' ? { blockedReason: stage.action } : {}) }
  if (node.claim?.pendingAction) return { action: node.claim.pendingAction, focused: false }
  if (stage?.stage === 'working') return stage.action === 'queued' ? { action: 'queued', focused: false } : { action: 'running', focused: true }
  return { action: stage?.stage === 'idle' ? 'idle' : node.status, focused: false }
}

/** Preserve the full registered graph; callers decide which focus nodes and dependencies to display. */
export function planGraph(host: PlanReadHost, id: string): PlanGraphView | undefined {
  const graph = host.plans.view(id)
  if (!graph) return undefined
  const { running, awaitingHuman } = host.attention.summary(id)
  const integration = host.planIntegration?.view(id)
  const paused = host.store.settings().paused || host.store.get(KV.plans.control(id))?.some(hold => hold.scope.kind === 'plan')
  let progressing = integration?.status === 'verifying' || integration?.status === 'releasing'
    || integration?.status === 'awaiting-release-verification'
    || (integration?.status === 'released-unverified' && integration.verification.status === 'pending')
  const nodes = graph.nodes.map(node => {
    const ticket = claimedTicket(host, id, node)
    const attention = ticket && host.attention.forTicket(ticket.id), recovery = ticket && host.stagnation.view(ticket.id)
    const activity = nodeActivity(host, id, node, ticket && ticketStage(ticket), attention, recovery)
    switch (activity.action) {
      case 'running': case 'queued': case 'launch': case 'resume': case 'diagnose': case 'reassigned':
      case 'review': case 'awaiting-delivery': case 'waiting-for-slot': progressing = true
    }
    return { ...node, ...activity, ...(attention ? { attention } : {}),
      ...(recovery ? { recovery: { status: recovery.status, failureId: recovery.failureId, read: `plan/${id}/node/${node.id}` } } : {}) }
  })
  const status = integration?.status === 'delivered' || integration?.status === 'released' ? 'completed'
    : paused ? 'paused' : progressing ? 'in-progress' : 'waiting'
  return { ...graph, nodes, backendCount: graph.stats.backend.total, frontendCount: graph.stats.frontend.total,
    summary: { status, running, awaitingHuman } }
}

export function planNodeDetail(host: PlanReadHost, id: string, nodeId: string): PlanNodeDetailView | undefined {
  const node = host.plans.node(id, nodeId)
  if (!node) return undefined
  const definition = host.plans.definition(id, nodeId)
  if (!definition) return undefined
  const criteria = definition.node.acceptance.map(id => {
    const { statement, observable, delivery } = definition.acceptance[id - 1]!
    return { id: String(id), statement, observable, delivery: delivery! }
  })
  const ticket = claimedTicket(host, id, node)
  const stage = ticket && ticketStage(ticket), execution = ticket && ticketExecution(ticket)
  const attention = ticket && host.attention.forTicket(ticket.id), recovery = ticket && host.stagnation.view(ticket.id)
  return { ...node, ...nodeActivity(host, id, node, stage, attention, recovery), criteria,
    ...(ticket && stage ? { ticketId: ticket.id, ticketStage: stage } : {}), ...(execution ? { execution } : {}),
    ...(attention ? { attention } : {}), ...(recovery ? { recovery } : {}) }
}
