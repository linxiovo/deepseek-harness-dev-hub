/**
 * The panel's reading of a Plan DAG: the tone of each node, the words for its action and its wait, the two review lanes and
 * where an interface contract is read from. Pure functions over the API views, shared by the Hub page and the conversation dock.
 */
import type { ApiResponse } from '../app/api.ts'
import { PLAN_ROLES, type PlanRole } from '../core/plan.ts'
import type { DshSuperagentKey } from './locales.ts'
import { when, type T } from './text.ts'

export { PLAN_ROLES, type PlanRole }
export type PlanGraph = ApiResponse<'GET plans/:id'>
export type PlanNode = PlanGraph['nodes'][number]
export type PlanNodeDetail = ApiResponse<'GET plans/:id/nodes/:nodeId'>
export type PlanAction = PlanNode['action']
export type PlanStatus = PlanGraph['summary']['status']
export type PlanViewMode = 'focus' | 'all'
type DeliveryEvidence = ApiResponse<'GET tickets/:id/delivery-check'>
export type PlanReview = DeliveryEvidence['evidence']['local']['reviews'][number]
/** Every node of the current revision by id, read with `view=all` and no role, so a hidden prerequisite keeps its name and role. */
export type PlanDirectory = ReadonlyMap<string, PlanNode>

/**
 * Visual families of node state, in the order a reader needs them: what needs a person first, delivered work last.
 * Each tone also has a glyph and words, so color is never the only carrier.
 */
export const PLAN_TONES = ['attention', 'live', 'queued', 'blocked', 'paused', 'failed', 'delivered', 'idle'] as const
export type PlanTone = typeof PLAN_TONES[number]

const TONE: Record<PlanAction, PlanTone> = {
  answer: 'attention', credential: 'attention', delivery: 'attention',
  running: 'live', diagnose: 'live', reassigned: 'live', review: 'live', 'awaiting-delivery': 'live',
  claimed: 'queued', 'waiting-for-slot': 'queued', queued: 'queued', launch: 'queued', resume: 'queued',
  blocked: 'blocked',
  paused: 'paused', 'quota-paused': 'paused', 'waiting-for-budget': 'paused', stalled: 'paused',
  failed: 'failed', stopped: 'failed',
  delivered: 'delivered',
  idle: 'idle', superseded: 'idle',
}
export const planTone = (node: Pick<PlanNode, 'action'>): PlanTone => TONE[node.action]

export const TONE_LABEL: Record<PlanTone, DshSuperagentKey> = {
  attention: 'plan.tone.attention', live: 'plan.tone.live', queued: 'plan.tone.queued', blocked: 'plan.tone.blocked',
  paused: 'plan.tone.paused', failed: 'plan.tone.failed', delivered: 'plan.tone.delivered', idle: 'plan.tone.idle',
}

const ACTION: Record<PlanAction, DshSuperagentKey> = {
  claimed: 'dock.claimed', 'waiting-for-slot': 'dock.waiting-for-slot', queued: 'stage.queued', launch: 'dock.launch',
  resume: 'dock.resume', running: 'stage.working', diagnose: 'dock.diagnose', reassigned: 'dock.reassigned', review: 'stage.review',
  'awaiting-delivery': 'dock.awaiting-delivery', answer: 'stage.answer', credential: 'dock.credential', delivery: 'stage.delivery',
  blocked: 'plan.action.blocked', paused: 'dock.paused', 'quota-paused': 'dock.quota-paused', 'waiting-for-budget': 'dock.waiting-for-budget',
  stalled: 'dock.stalled', failed: 'plan.action.failed', stopped: 'plan.action.stopped', delivered: 'planDelivery.status.delivered',
  idle: 'stage.idle', superseded: 'dock.superseded',
}
type BlockedReason = NonNullable<PlanNode['blockedReason']>
/** A blocked node is named by what blocks it; the other reasons already have their own action. */
const BLOCKED: Partial<Record<BlockedReason, DshSuperagentKey>> = {
  'superseded-writers': 'dock.superseded-writers', 'invalid-ticket-binding': 'dock.invalid-ticket-binding',
  'unverified-delivery': 'dock.unverified-delivery', blocked: 'stage.blocked', 'plan-control': 'dock.plan-control',
}

type Described = Pick<PlanNode, 'id' | 'role' | 'action' | 'blockedReason' | 'waiting_for' | 'waiting_on' | 'blockedBy' | 'attention'
  | 'claim' | 'delivery'>

/** The prerequisites a node still waits for: the host's `waiting_on`, else its undelivered `blockedBy`. */
export function pendingPrerequisites(node: Pick<PlanNode, 'waiting_on' | 'blockedBy'>, directory: PlanDirectory): string[] {
  if (node.waiting_on?.length) return node.waiting_on
  return node.blockedBy.filter(id => directory.get(id)?.action !== 'delivered')
}

/**
 * A frontend node that waits for a backend prerequisite with an interface contract waits for that interface to merge.
 * The API only says `predecessors`; the interface reading combines the roles and contracts of the named prerequisites.
 */
export function waitsForInterface(node: Pick<PlanNode, 'role' | 'waiting_on' | 'blockedBy'>, directory: PlanDirectory): boolean {
  return node.role === 'frontend' && pendingPrerequisites(node, directory)
    .some(id => directory.get(id)?.role === 'backend' && directory.get(id)?.interfaceContract !== undefined)
}

const waitsForPrerequisites = (node: Described) => node.action === 'blocked'
  && (node.blockedReason === 'predecessors' || (!node.blockedReason && node.waiting_for === 'predecessors'))

/** The current step in words, never only a color. */
export function planActionText(t: T, node: Described, directory: PlanDirectory): string {
  if (waitsForPrerequisites(node)) return t(waitsForInterface(node, directory) ? 'plan.wait.interface' : 'plan.wait.predecessors')
  const reason = node.action === 'blocked' && node.blockedReason ? BLOCKED[node.blockedReason] : undefined
  return t(reason ?? ACTION[node.action])
}

/** Up to two names, then how many more: a card has one line for them. */
export function nameList(t: T, ids: readonly string[], directory: PlanDirectory): string {
  const names = ids.map(id => directory.get(id)?.title ?? id)
  return names.length <= 2 ? names.join(t('listSeparator'))
    : t('plan.namesMore', { names: names.slice(0, 2).join(t('listSeparator')), count: names.length - 2 })
}

/**
 * The fact under the action: who or what the node waits for, else when its current step started.
 * Returns undefined when there is nothing beyond the action itself.
 */
export function planNodeDetail(t: T, node: Described, directory: PlanDirectory): string | undefined {
  if (node.attention) return t('plan.detail.credential', { title: node.attention.title })
  if (waitsForPrerequisites(node)) {
    const ids = pendingPrerequisites(node, directory)
    return ids.length ? t('plan.detail.waitingOn', { names: nameList(t, ids, directory) }) : undefined
  }
  if (node.blockedReason === 'superseded-writers' && node.waiting_on?.length) {
    return t('plan.detail.waitingOn', { names: nameList(t, node.waiting_on, directory) })
  }
  const lang = t('lang')
  if (node.action === 'delivered' && node.delivery) return t('plan.detail.delivered', { time: when(node.delivery.verifiedAt, lang) })
  if (TONE[node.action] === 'live' && node.claim?.startedAt) return t('plan.detail.started', { time: when(node.claim.startedAt, lang) })
  if (node.claim && TONE[node.action] === 'queued') return t('plan.detail.claimed', { time: when(node.claim.claimedAt, lang) })
  return undefined
}

/** One sentence that a screen reader announces for a node: name, role, action and wait. */
export function planNodeLabel(t: T, node: Described & Pick<PlanNode, 'title'>, directory: PlanDirectory): string {
  return [node.title, t(`dock.${node.role}`), planActionText(t, node, directory), planNodeDetail(t, node, directory)]
    .filter(Boolean).join(t('plan.labelSeparator'))
}

const PLAN_STATUS: Record<PlanStatus, { label: DshSuperagentKey; hint: DshSuperagentKey }> = {
  'in-progress': { label: 'plan.status.in-progress', hint: 'plan.statusHint.in-progress' },
  waiting: { label: 'plan.status.waiting', hint: 'plan.statusHint.waiting' },
  paused: { label: 'plan.status.paused', hint: 'plan.statusHint.paused' },
  completed: { label: 'plan.status.completed', hint: 'plan.statusHint.completed' },
}
/** The Plan's own state comes from `summary.status`: a node that waits never relabels a Plan that still makes progress. */
export const planStatusText = (t: T, status: PlanStatus) => ({ label: t(PLAN_STATUS[status].label), hint: t(PLAN_STATUS[status].hint) })

export type ReviewAxis = PlanReview['axis']
export type ReviewLaneState = 'pending' | 'passed' | 'blocked'
export interface ReviewLane { axis: ReviewAxis; state: ReviewLaneState; review?: PlanReview }
export const REVIEW_AXES = ['standards', 'spec'] as const satisfies readonly ReviewAxis[]
/**
 * The two independent review lanes of the current candidate, from delivery-check's `local.reviews`.
 * A lane without a submission is pending; a blocked conclusion or any blocker blocks it.
 */
export function reviewLanes(reviews: readonly PlanReview[]): ReviewLane[] {
  return REVIEW_AXES.map(axis => {
    const review = reviews.filter(item => item.axis === axis).sort((a, b) => b.at.localeCompare(a.at))[0]
    if (!review) return { axis, state: 'pending' }
    return { axis, review, state: review.conclusion === 'passed' && review.blockers.length === 0 ? 'passed' : 'blocked' }
  })
}
/** Both lanes passed by one reviewer Session are not independent; delivery-check reports the gap and the lanes say why. */
export function sameReviewer(lanes: readonly ReviewLane[]): boolean {
  const [standards, spec] = lanes
  return !!standards?.review && !!spec?.review && standards.review.reviewer_session === spec.review.reviewer_session
}

/**
 * Where a provider's interface contract is read from: its Ticket candidate while the provider is claimed and undelivered,
 * otherwise mainline. Formal delivery merged the candidate, and an unclaimed node has no candidate to read.
 */
export function contractSource(provider: Pick<PlanNode, 'action'>, ticketId: string | undefined): { ticketId?: string } {
  return provider.action !== 'delivered' && ticketId ? { ticketId } : {}
}

/** Nodes of the directory that list `id` among their prerequisites, in registration order. */
export function dependentsOf(id: string, directory: PlanDirectory): string[] {
  return [...directory.values()].filter(node => node.blockedBy.includes(id)).map(node => node.id)
}

/** A ticket count in words; English needs its singular, Chinese reads the same either way. */
export const ticketCount = (t: T, count: number, total = false): string => t(count === 1
  ? total ? 'plan.ticketTotalOne' : 'plan.ticketCountOne' : total ? 'plan.ticketTotal' : 'plan.ticketCount', { count })

/** Delivered share of one role, or undefined when the role has no nodes. */
export const deliveredPercent = ({ delivered, total }: { delivered: number; total: number }): number | undefined =>
  total > 0 ? Math.round(delivered / total * 100) : undefined
