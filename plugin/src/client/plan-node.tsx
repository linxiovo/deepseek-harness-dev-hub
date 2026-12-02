/**
 * The node drawer of a Plan DAG, shared by the Hub page (a side sheet) and the conversation dock (an inline panel).
 * Dependencies sit in its header and open other nodes; interface documents have their own tab and open the separate Doc Tree.
 * Each tab shows only what the API observed: a node without a Ticket says so instead of filling in evidence.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ApiResponse } from '../app/api.ts'
import { ApiError, usePoll, type Call } from './api.ts'
import { Button, Icon, Tag, useLayer, type TagTone } from './controls.tsx'
import { CredentialCard } from './conversation-cards.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { PlanDelivery } from './plan-delivery.tsx'
import { RoleGlyph, ToneGlyph } from './plan-graph.tsx'
import { contractSource, dependentsOf, planActionText, planNodeDetail, planTone, reviewLanes, sameReviewer, type PlanDirectory,
  type PlanNode, type PlanNodeDetail, type PlanReview } from './plan-model.ts'
import { errorText, valueLabel, when, type T } from './text.ts'
import { KeyValues } from './widgets.tsx'

export const NODE_TABS = ['acceptance', 'execution', 'evidence', 'docs', 'metering', 'artifact'] as const
export type NodeTab = typeof NODE_TABS[number]
const TAB_LABEL: Record<NodeTab, DshSuperagentKey> = { acceptance: 'plan.tab.acceptance', execution: 'plan.tab.execution',
  evidence: 'plan.tab.evidence', docs: 'plan.tab.docs', metering: 'plan.tab.metering', artifact: 'plan.tab.artifact' }

/** A Doc Tree to open beside the graph: a repository path, read from a Ticket's candidate or, without `ticketId`, from mainline. */
export interface PlanDocTarget { path?: string; ticketId?: string }
type Delivery = ApiResponse<'GET tickets/:id/delivery-check'>
type Subtotal = ApiResponse<'GET tickets/:id/meter'>['total']

/** One read per key, again on `reload`; a refresh keeps the last answer on screen until the next one arrives. */
function useOnce<V>(load: () => Promise<V>, key: string) {
  const loader = useRef(load)
  loader.current = load
  const [tick, setTick] = useState(0)
  const [state, setState] = useState<{ key: string; tick: number; data?: V; error?: Error }>()
  useEffect(() => {
    let active = true
    loader.current().then(data => { if (active) setState({ key, tick, data }) },
      failure => { if (active) setState({ key, tick, error: failure instanceof Error ? failure : new Error(String(failure)) }) })
    return () => { active = false }
  }, [key, tick])
  const current = state?.key === key ? state : undefined
  return { data: current?.data, error: current?.error, loading: current?.tick !== tick, reload: () => setTick(value => value + 1) }
}

function Block({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section className="dt-plan-block">
    <h3 className="dt-plan-block-title"><span>{title}</span>{aside}</h3>
    {children}
  </section>
}
const Mono = ({ children }: { children: ReactNode }) => <span className="dt-mono">{children}</span>
const Hint = ({ children }: { children: ReactNode }) => <p className="dt-hint">{children}</p>
function Pending({ t, error }: { t: T; error?: Error | undefined }) {
  return error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint" role="status">{t('loading')}</p>
}
/** A truthful empty state: what is not there yet, and when it will be. */
function Empty({ title, children }: { title: string; children: ReactNode }) {
  return <div className="dt-plan-empty">
    <svg className="dt-plan-empty-art" width="56" height="40" viewBox="0 0 56 40" fill="none" aria-hidden>
      <rect x="1" y="6" width="22" height="16" rx="5" />
      <rect x="33" y="18" width="22" height="16" rx="5" strokeDasharray="3 3" />
      <path d="M23 14c6 0 4 12 10 12" strokeDasharray="2 3" />
    </svg>
    <p className="dt-plan-empty-title">{title}</p>
    <p className="dt-hint">{children}</p>
  </div>
}
function Refresh({ t, busy, onClick }: { t: T; busy: boolean; onClick: () => void }) {
  return <Button size="sm" variant="ghost" className={busy ? 'dt-btn-busy' : undefined} icon={<Icon name="refresh" size={13} />}
    disabled={busy} onClick={onClick}>{t('refreshLabel')}</Button>
}

export interface PlanNodeSheetProps {
  call: Call
  t: T
  planId: string
  nodeId: string
  /** Every node of the current revision, so hidden prerequisites and dependents keep their names. */
  directory: PlanDirectory
  variant?: 'drawer' | 'inline'
  onSelect: (id: string) => void
  onClose: () => void
  onOpenDoc?: ((target: PlanDocTarget) => void) | undefined
  onOpenTicket?: ((ticketId: string) => void) | undefined
  /** After a credential check the graph is read again, because the node's action may have changed. */
  onChanged?: (() => void) | undefined
}

/** One node's work, documents and evidence, behind a header that keeps its dependency navigation in reach. */
export function PlanNodeSheet({ call, t, planId, nodeId, directory, variant = 'drawer', onSelect, onClose, onOpenDoc, onOpenTicket,
  onChanged }: PlanNodeSheetProps) {
  const [tab, setTab] = useState<NodeTab>('acceptance')
  // A tab keeps its reads once opened for this node, so returning to it does not ask the host again.
  const [seen, setSeen] = useState<{ node: string; tabs: readonly NodeTab[] }>({ node: nodeId, tabs: [tab] })
  const visited = seen.node === nodeId ? seen.tabs : [tab]
  const open = (next: NodeTab) => { setTab(next); setSeen({ node: nodeId, tabs: visited.includes(next) ? visited : [...visited, next] }) }
  const read = usePoll(() => call('GET plans/:id/nodes/:nodeId', { id: planId, nodeId }), [call, planId, nodeId], 10_000)
  // `usePoll` keeps the previous answer across a change of node; only this node's answer may be shown.
  const detail = read.data?.id === nodeId ? read.data : undefined
  const node = detail ?? directory.get(nodeId)
  const panel = useRef<HTMLDivElement>(null)
  const titleId = useId(), base = useId().replace(/[^\w-]/g, '')
  useLayer(panel, variant === 'drawer', onClose)
  useEffect(() => { if (variant === 'inline') panel.current?.scrollIntoView?.({ block: 'nearest' }) }, [variant, nodeId])
  const tone = node ? planTone(node) : 'idle'
  const walk = (event: KeyboardEvent, current: NodeTab) => {
    const index = NODE_TABS.indexOf(current)
    const step: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: NODE_TABS.length - 1 }
    const next = step[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = NODE_TABS[(next + NODE_TABS.length) % NODE_TABS.length]!
    open(target)
    requestAnimationFrame(() => document.getElementById(`${base}-tab-${target}`)?.focus())
  }
  const refresh = async () => { await read.reload(); onChanged?.() }
  const unclaimed = (hint: DshSuperagentKey) => <Empty title={t('plan.unclaimed')}>{t(hint)}</Empty>
  const section = (value: NodeTab): ReactNode => {
    if (value === 'artifact') return <PlanDelivery call={call} t={t} planId={planId} explainEmpty />
    if (!detail) return <Pending t={t} error={read.error} />
    switch (value) {
      case 'acceptance': return <Acceptance t={t} detail={detail} />
      case 'execution': return <Execution t={t} detail={detail} onOpenTicket={onOpenTicket} />
      case 'evidence': return detail.ticketId ? <Evidence t={t} call={call} ticketId={detail.ticketId} /> : unclaimed('plan.unclaimedEvidence')
      case 'docs': return <Documents t={t} call={call} planId={planId} detail={detail} directory={directory} onOpenDoc={onOpenDoc} />
      case 'metering': return detail.ticketId ? <Metering t={t} call={call} ticketId={detail.ticketId} /> : unclaimed('plan.unclaimedMeter')
    }
  }

  const body = <div ref={panel} className="dt-plan-sheet" data-variant={variant} data-tone={tone}
    role={variant === 'drawer' ? 'dialog' : 'region'} aria-modal={variant === 'drawer' || undefined} aria-labelledby={titleId} tabIndex={-1}>
    <header className="dt-plan-sheet-head">
      <div className="dt-plan-sheet-bar">
        {node && <span className="dt-plan-sheet-role" data-role={node.role}><RoleGlyph role={node.role} size={12} />{t(`dock.${node.role}`)}</span>}
        <span className="dt-plan-sheet-id">{nodeId}</span>
        <span className="dt-plan-sheet-tools">
          <button type="button" className="dt-plan-icon" aria-label={t('refreshLabel')} title={t('refreshLabel')}
            onClick={() => { void refresh() }}><Icon name="refresh" size={14} /></button>
          <button type="button" className="dt-plan-icon" aria-label={t('close')} title={t('close')} onClick={onClose}>
            <Icon name="close" size={14} /></button>
        </span>
      </div>
      <h2 id={titleId} className="dt-plan-sheet-title">{node?.title ?? nodeId}</h2>
      {node && <p className="dt-plan-sheet-state" data-tone={tone}><ToneGlyph tone={tone} size={14} />
        <span className="dt-plan-sheet-action">{planActionText(t, node, directory)}</span>
        {planNodeDetail(t, node, directory) && <span className="dt-plan-sheet-detail">{planNodeDetail(t, node, directory)}</span>}</p>}
      {node && <Dependencies t={t} node={node} directory={directory} onSelect={onSelect} />}
    </header>
    {read.error && !detail && <p className="dt-error dt-plan-sheet-error" role="alert">{read.error.message}</p>}
    {node?.attention && <div className="dt-plan-sheet-attention">
      <CredentialCard action={node.attention} call={call} t={t} refresh={refresh} />
    </div>}
    <div className="dt-plan-sheet-tabs" role="tablist" aria-label={t('plan.nodeSections')}>
      {NODE_TABS.map(value => <button key={value} type="button" role="tab" id={`${base}-tab-${value}`} aria-selected={tab === value}
        aria-controls={`${base}-panel-${value}`} tabIndex={tab === value ? 0 : -1} className="dt-plan-sheet-tab" onClick={() => open(value)}
        onKeyDown={event => walk(event, value)}>{t(TAB_LABEL[value])}</button>)}
    </div>
    <div className="dt-plan-sheet-scroll">
      {NODE_TABS.filter(value => visited.includes(value)).map(value => <div key={`${nodeId}:${value}`} className="dt-plan-sheet-body"
        role="tabpanel" id={`${base}-panel-${value}`} aria-labelledby={`${base}-tab-${value}`} hidden={value !== tab}>
        {section(value)}
      </div>)}
    </div>
  </div>
  if (variant !== 'drawer') return body
  return createPortal(<div className="dt-plan-overlay" role="presentation">
    <div className="dt-plan-overlay-mask" aria-hidden="true" onClick={onClose} />
    {body}
  </div>, document.body)
}

/** Prerequisites and dependents as buttons that open their own drawer; the graph's edges, not a document tree. */
function Dependencies({ t, node, directory, onSelect }: {
  t: T; node: Pick<PlanNode, 'id' | 'blockedBy'>; directory: PlanDirectory; onSelect: (id: string) => void
}) {
  const row = (label: string, ids: readonly string[], none: string) => <div className="dt-plan-deps-row">
    <span className="dt-plan-deps-label">{label}<span className="dt-plan-deps-count">{ids.length}</span></span>
    {ids.length ? <span className="dt-plan-deps-items">{ids.map(id => {
      const item = directory.get(id), tone = item ? planTone(item) : 'idle'
      const action = item ? planActionText(t, item, directory) : undefined
      return <button key={id} type="button" className="dt-plan-dep" data-tone={tone} onClick={() => onSelect(id)}
        aria-label={[item?.title ?? id, action].filter(Boolean).join(t('plan.labelSeparator'))} title={action}>
        <ToneGlyph tone={tone} size={12} /><span className="dt-plan-dep-name">{item?.title ?? id}</span>
      </button>
    })}</span> : <span className="dt-plan-deps-none">{none}</span>}
  </div>
  return <nav className="dt-plan-deps" aria-label={t('plan.dependencies')}>
    {row(t('plan.predecessors'), node.blockedBy, t('plan.noPredecessors'))}
    {row(t('plan.successors'), dependentsOf(node.id, directory), t('plan.noSuccessors'))}
  </nav>
}

const DELIVERY_ROLE: Record<PlanNodeDetail['criteria'][number]['delivery'], DshSuperagentKey> = {
  backend: 'plan.verifiedBy.backend', frontend: 'plan.verifiedBy.frontend', 'cross-end': 'plan.verifiedBy.cross-end' }
function Acceptance({ t, detail }: { t: T; detail: PlanNodeDetail }) {
  return <>
    <Block title={t('plan.acceptance')} aside={<span className="dt-plan-block-note">{t('plan.acceptanceSource')}</span>}>
      {detail.criteria.length === 0 ? <Hint>{t('plan.noCriteria')}</Hint> : <ol className="dt-plan-criteria">
        {detail.criteria.map(criterion => <li key={criterion.id} className="dt-plan-criterion">
          <span className="dt-plan-criterion-id">{criterion.id}</span>
          <div className="dt-plan-criterion-body">
            <p className="dt-plan-criterion-statement">{criterion.statement}</p>
            <p className="dt-plan-criterion-observable">{criterion.observable}</p>
            <span className="dt-plan-criterion-role" data-role={criterion.delivery}>{t(DELIVERY_ROLE[criterion.delivery])}</span>
          </div>
        </li>)}</ol>}
    </Block>
    <Block title={t('dock.demonstration')}><p className="dt-plan-quote">{detail.demonstration}</p></Block>
    {detail.instructions.length > 0 && <Block title={t('plan.instructions')}>
      <ul className="dt-plan-notes">{detail.instructions.map(message => <li key={`${message.sessionId}:${message.messageId}`}>
        <p>{message.text}</p><span className="dt-mono">{message.sessionId}</span>
      </li>)}</ul>
    </Block>}
  </>
}

type Recovery = NonNullable<PlanNodeDetail['recovery']>['status']
const RECOVERY: Record<Recovery, DshSuperagentKey> = { watching: 'plan.recovery.watching', diagnose: 'dock.diagnose',
  reassigned: 'dock.reassigned', stalled: 'dock.stalled', 'quota-paused': 'dock.quota-paused', 'waiting-for-budget': 'dock.waiting-for-budget',
  paused: 'dock.paused', held: 'plan.recovery.held', inactive: 'plan.recovery.inactive' }
const stageText = (t: T, stage: NonNullable<PlanNodeDetail['ticketStage']>): string => stage.stage === 'ended' ? t('ticket.ended')
  : stage.stage === 'idle' ? t('stage.idle') : stage.stage === 'working' ? t(stage.action === 'queued' ? 'stage.queued' : 'stage.working')
    : t(`stage.${stage.action}`)

function Execution({ t, detail, onOpenTicket }: { t: T; detail: PlanNodeDetail; onOpenTicket?: ((ticketId: string) => void) | undefined }) {
  const { execution, claim, delivery, recovery, ticketId, ticketStage } = detail
  if (!ticketId) return <Empty title={t('plan.unclaimed')}>{t('plan.unclaimedExecution')}</Empty>
  const preparation = execution?.preparation
  const prepared = !preparation || preparation.state === 'unverified' ? t('unverified') : valueLabel(t, 'preparation', preparation.state)
  const preparedTone: TagTone = preparation?.state === 'verified' ? 'success' : preparation?.state === 'rejected' ? 'danger' : 'neutral'
  const rows: [string, ReactNode][] = [[t('ticketId'), <Mono>{ticketId}</Mono>]]
  if (ticketStage) rows.push([t('plan.ticketStage'), stageText(t, ticketStage)])
  return <>
    <Block title={t('plan.ticket')} aside={onOpenTicket && <Button size="sm" variant="outline" icon={<Icon name="external" size={13} />}
      onClick={() => onOpenTicket(ticketId)}>{t('openTicket')}</Button>}>
      <KeyValues rows={rows} />
    </Block>
    <Block title={t('plan.worktree')}>
      {execution ? <KeyValues rows={[
        ...execution.repository ? [[t('executionRepository'), <Mono>{execution.repository}</Mono>] as [string, ReactNode]] : [],
        [t('executionWorktree'), <Mono>{execution.worktree ?? execution.directory}</Mono>],
        ...execution.branch ? [[t('executionBranch'), <Mono>{execution.branch}</Mono>] as [string, ReactNode]] : [],
        ...execution.base ? [[t('executionBaseRef'), <Mono>{execution.base.ref}</Mono>] as [string, ReactNode],
          [t('executionBaseSha'), <Mono>{execution.base.sha}</Mono>] as [string, ReactNode]] : [],
        [t('preparationState'), <Tag tone={preparedTone}>{prepared}</Tag>],
        ...preparation && 'reason' in preparation && preparation.reason ? [[t('plan.reason'), preparation.reason] as [string, ReactNode]] : [],
        ...execution.session ? [[t('workerSession'), <Mono>{execution.session}</Mono>] as [string, ReactNode]] : [],
        [t('activeWriter'), execution.active_writer ? <Mono>{execution.active_writer.assignment} · {execution.active_writer.session}</Mono>
          : t('activeWriterNone')],
      ]} /> : <Hint>{t('plan.noExecution')}</Hint>}
    </Block>
    {claim && <Block title={t('plan.claim')}>
      <KeyValues rows={[
        [t('term.assignment'), <Mono>{claim.assignmentId}</Mono>],
        [t('workerSession'), <Mono>{claim.session}</Mono>],
        [t('plan.claimedAt'), when(claim.claimedAt, t('lang'))],
        ...claim.startedAt ? [[t('plan.startedAt'), when(claim.startedAt, t('lang'))] as [string, ReactNode]] : [],
        ...claim.pendingAction ? [[t('plan.pendingAction'), t(`dock.${claim.pendingAction}`)] as [string, ReactNode]] : [],
      ]} />
    </Block>}
    {delivery && <Block title={t('plan.receipt')}>
      <KeyValues rows={[
        [t('plan.receiptId'), <Mono>{delivery.receiptId}</Mono>],
        [t('mainlineCandidate'), <Mono>{delivery.candidate}</Mono>],
        [t('mainlineIntegration'), <Mono>{delivery.integration}</Mono>],
        [t('mainlineActual'), <Mono>{delivery.actual}</Mono>],
        [t('plan.verifiedAt'), when(delivery.verifiedAt, t('lang'))],
      ]} />
    </Block>}
    {recovery && <Block title={t('plan.recovery')}>
      <KeyValues rows={[
        [t('statusTitle'), t(RECOVERY[recovery.status])],
        [t('plan.attempts'), String(recovery.attempts)],
        ...recovery.reason ? [[t('plan.reason'), recovery.reason] as [string, ReactNode]] : [],
      ]} />
    </Block>}
  </>
}

const REVIEW_AXIS: Record<PlanReview['axis'], DshSuperagentKey> = { standards: 'plan.review.standards', spec: 'plan.review.spec' }
const REVIEW_STATE: Record<'pending' | 'passed' | 'blocked', { label: DshSuperagentKey; tone: 'queued' | 'delivered' | 'failed' }> = {
  pending: { label: 'plan.review.pending', tone: 'queued' }, passed: { label: 'plan.review.passed', tone: 'delivered' },
  blocked: { label: 'plan.review.blocked', tone: 'failed' } }
const RESULT: Record<'passed' | 'failed' | 'not_run', { label: DshSuperagentKey; tone: TagTone }> = {
  passed: { label: 'plan.result.passed', tone: 'success' }, failed: { label: 'plan.result.failed', tone: 'danger' },
  not_run: { label: 'plan.result.not_run', tone: 'neutral' } }
const TESTS: Record<NonNullable<Delivery['evidence']['local']['tests']>['result'], { label: DshSuperagentKey; tone: TagTone }> = {
  reported_passed: { label: 'plan.tests.reported_passed', tone: 'success' }, unverified: { label: 'plan.tests.unverified', tone: 'neutral' },
  failed: { label: 'plan.tests.failed', tone: 'danger' } }

/** A delivery-check gap in words: the code names a missing proof, and the panel never shows it as a raw identifier. */
function gap(t: T, code: string): string {
  const [kind, id] = code.split(':', 2)
  if (id && kind === 'acceptance') return t('plan.missing.criterion', { id })
  if (id && kind === 'repair') return t('plan.missing.repair', { id })
  return valueLabel(t, 'plan.missing', code)
}

function Evidence({ t, call, ticketId }: { t: T; call: Call; ticketId: string }) {
  const read = useOnce(() => call('GET tickets/:id/delivery-check', { id: ticketId }), ticketId)
  const refresh = <Refresh t={t} busy={read.loading} onClick={read.reload} />
  if (!read.data) return read.error instanceof ApiError && read.error.missing
    ? <Empty title={t('plan.noEvidence')}>{t('plan.noEvidenceHint')}</Empty> : <Pending t={t} error={read.error} />
  const data = read.data, local = data.evidence.local, lanes = reviewLanes(local.reviews)
  const formal = data.formal_delivery
  return <>
    <div className="dt-plan-verdict" data-ready={data.ready || undefined}>
      <ToneGlyph tone={data.ready ? 'delivered' : 'blocked'} size={18} />
      <div className="dt-plan-verdict-copy">
        <strong>{t(data.ready ? 'plan.evidenceReady' : 'plan.evidenceNotReady')}</strong>
        <span>{t('plan.observedAt', { time: when(data.evidence.observed_at, t('lang')) })}</span>
      </div>
      {refresh}
    </div>
    {data.missing.length > 0 && <ul className="dt-plan-gaps" aria-label={t('plan.missingTitle')}>
      {data.missing.map(code => <li key={code}>{gap(t, code)}</li>)}
    </ul>}
    {read.error && <p className="dt-error" role="alert">{read.error.message}</p>}
    <Block title={t('plan.reviews')} aside={<span className="dt-plan-block-note">{t('plan.reviewsNote')}</span>}>
      <div className="dt-plan-lanes">{lanes.map(lane => <article key={lane.axis} className="dt-plan-lane" data-state={lane.state}>
        <header className="dt-plan-lane-head">
          <span className="dt-plan-lane-axis">{t(REVIEW_AXIS[lane.axis])}</span>
          <span className="dt-plan-lane-state" data-tone={REVIEW_STATE[lane.state].tone}>
            <ToneGlyph tone={REVIEW_STATE[lane.state].tone} size={12} />{t(REVIEW_STATE[lane.state].label)}</span>
        </header>
        {lane.review ? <>
          <p className="dt-plan-lane-summary">{lane.review.summary}</p>
          {lane.review.blockers.length > 0 && <ul className="dt-plan-blockers">
            {lane.review.blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}</ul>}
          <span className="dt-plan-lane-meta"><Mono>{lane.review.reviewer_session}</Mono> · {when(lane.review.at, t('lang'))}</span>
        </> : <p className="dt-hint">{t('plan.review.none')}</p>}
      </article>)}</div>
      {sameReviewer(lanes) && <p className="dt-error">{t('plan.review.sameReviewer')}</p>}
    </Block>
    <Block title={t('plan.acceptanceResults')}>
      {local.acceptance.length === 0 ? <Hint>{t('plan.noAcceptanceResults')}</Hint> : <ul className="dt-plan-results">
        {local.acceptance.map(item => <li key={item.id}>
          <span className="dt-plan-criterion-id">{item.id}</span>
          <span className="dt-plan-result-text">{item.text}</span>
          {item.result ? <Tag tone={RESULT[item.result.status].tone}>{t(RESULT[item.result.status].label)}</Tag>
            : <Tag tone="outline">{t('plan.result.none')}</Tag>}
        </li>)}
      </ul>}
    </Block>
    <Block title={t('plan.checks')}>
      <KeyValues rows={[
        [t('plan.tests'), local.tests ? <Tag tone={TESTS[local.tests.result].tone}>{t(TESTS[local.tests.result].label)}</Tag> : t('plan.result.none')],
        ...local.tests ? [[t('plan.testsScope'), valueLabel(t, 'plan.scope', local.tests.evidence.scope)] as [string, ReactNode]] : [],
        [t('plan.docsCheck'), local.docs ? valueLabel(t, 'plan.docs', local.docs.structure) : t('plan.result.none')],
        [t('plan.cleanWorktree'), t(data.clean ? 'yes' : 'no')],
        [t('mainlineCandidate'), data.candidate ? <Mono>{data.candidate}</Mono> : t('empty')],
      ]} />
      {local.tests && local.tests.evidence.checks.length > 0 && <ul className="dt-plan-runs">
        {local.tests.evidence.checks.map((check, index) => <li key={index} data-status={check.status}>
          <Mono>{check.command}</Mono><span>{valueLabel(t, 'plan.run', check.status)}</span>
        </li>)}
      </ul>}
      {local.failed_checks.length > 0 && <ul className="dt-plan-runs">
        {local.failed_checks.map(item => <li key={item.failure.id} data-status="failed">
          <Mono>{item.failure.command}</Mono><span>{t(item.rerun ? 'plan.rerun' : 'plan.awaitingRerun')}</span>
        </li>)}
      </ul>}
    </Block>
    <Block title={t('plan.ci')} aside={<Tag tone={data.ci_status === 'passed' ? 'success' : data.ci_status === 'not_passed' ? 'danger' : 'neutral'}>
      {valueLabel(t, 'plan.ciStatus', data.ci_status)}</Tag>}>
      {data.evidence.ci.evidence ? <ul className="dt-plan-runs">{data.evidence.ci.evidence.checks.map(check => <li key={`${check.workflowId}:${check.name}`}
        data-status={check.passed ? 'passed' : 'failed'}>
        <span>{check.name}</span><span>{check.conclusion ?? check.status}</span>
        {check.run && <a className="dt-inline-link" href={check.run.url} target="_blank" rel="noopener noreferrer">#{check.run.id}</a>}
      </li>)}</ul> : <Hint>{t('plan.ciNone')}</Hint>}
    </Block>
    {formal && <Block title={t('plan.formalDelivery')}>
      {formal.status === 'delivered' ? <KeyValues rows={[
        [t('plan.receiptId'), <Mono>{formal.receipt.receiptId}</Mono>],
        [t('mainlineIntegration'), <Mono>{formal.receipt.integration}</Mono>],
        [t('plan.verifiedAt'), when(formal.receipt.verifiedAt, t('lang'))],
      ]} /> : formal.status === 'pending' ? <Hint>{t('plan.formalPending')}</Hint>
        : <ul className="dt-plan-gaps">{formal.missing.map(code => <li key={code}>{gap(t, code)}</li>)}</ul>}
    </Block>}
  </>
}

/** The node's own interface contract, then each backend prerequisite's: the documents a frontend node builds against. */
function Documents({ t, call, planId, detail, directory, onOpenDoc }: {
  t: T; call: Call; planId: string; detail: PlanNodeDetail; directory: PlanDirectory; onOpenDoc?: ((target: PlanDocTarget) => void) | undefined
}) {
  const providers = detail.blockedBy.filter(id => directory.get(id)?.interfaceContract)
  return <>
    <p className="dt-plan-docs-note">{t('plan.docsNote')}</p>
    {detail.interfaceContract && <ContractCard t={t} title={t('plan.ownContract')} node={detail} ticketId={detail.ticketId}
      onOpenDoc={onOpenDoc} />}
    {providers.map(id => <ProviderContract key={id} t={t} call={call} planId={planId} id={id} directory={directory} onOpenDoc={onOpenDoc} />)}
    {!detail.interfaceContract && providers.length === 0 && <Hint>{t('plan.noContract')}</Hint>}
    {onOpenDoc && <Block title={t('dock.docTitle')}>
      <div className="dt-actions">
        {detail.ticketId && <Button size="sm" variant="outline" onClick={() => onOpenDoc({ ticketId: detail.ticketId })}>
          {t('plan.openCandidateDocs')}</Button>}
        <Button size="sm" variant="outline" onClick={() => onOpenDoc({})}>{t('plan.openMainlineDocs')}</Button>
      </div>
    </Block>}
  </>
}

/** A prerequisite's contract opens its Ticket candidate while that Ticket is undelivered; reading its claim needs its own detail. */
function ProviderContract({ t, call, planId, id, directory, onOpenDoc }: {
  t: T; call: Call; planId: string; id: string; directory: PlanDirectory; onOpenDoc?: ((target: PlanDocTarget) => void) | undefined
}) {
  const node = directory.get(id)!
  const read = useOnce(() => node.action !== 'delivered' && node.claim ? call('GET plans/:id/nodes/:nodeId', { id: planId, nodeId: id })
    : Promise.resolve(undefined), `${planId}:${id}:${node.action}`)
  if (read.loading && !read.data) return <Pending t={t} />
  return <ContractCard t={t} title={t('plan.providerContract', { title: node.title })} node={node} ticketId={read.data?.ticketId}
    onOpenDoc={onOpenDoc} error={read.error} />
}

function ContractCard({ t, title, node, ticketId, onOpenDoc, error }: {
  t: T; title: string; node: Pick<PlanNode, 'action' | 'interfaceContract'>; ticketId: string | undefined
  onOpenDoc?: ((target: PlanDocTarget) => void) | undefined; error?: Error | undefined
}) {
  const contract = node.interfaceContract!
  const source = contractSource(node, ticketId)
  const text = 'requirements' in contract ? contract.requirements : contract.previousRequirements
  return <article className="dt-plan-contract">
    <header className="dt-plan-contract-head">
      <span className="dt-plan-contract-title">{title}</span>
      <Tag tone={source.ticketId ? 'warning' : 'outline'}>{t(source.ticketId ? 'dock.docCandidate' : 'dock.docMainline')}</Tag>
    </header>
    <span className="dt-plan-contract-path"><Icon name="hash" size={12} /><Mono>{contract.path}</Mono></span>
    {text && <p className="dt-plan-contract-text">{'previousRequirements' in contract && contract.previousRequirements !== undefined
      ? t('plan.previousRequirements', { text }) : text}</p>}
    {error && <p className="dt-error" role="alert">{errorText(error)}</p>}
    {onOpenDoc && <Button size="sm" variant="outline" icon={<Icon name="external" size={13} />}
      onClick={() => onOpenDoc({ path: contract.path, ...source })}>{t('plan.openContract')}</Button>}
  </article>
}

const COMPONENTS = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens'] as const
const count = (t: T, value: number | null) => value === null ? t('plan.meter.unreported') : value.toLocaleString()
const tokens = (total: Subtotal) => total.reported_total_tokens ?? total.known_components_total_tokens

/** Attributed usage of the Ticket: null is unreported, zero calls is no observation, and shared overhead is never added in. */
function Metering({ t, call, ticketId }: { t: T; call: Call; ticketId: string }) {
  const read = useOnce(() => call('GET tickets/:id/meter', { id: ticketId }), ticketId)
  if (!read.data) return read.error instanceof ApiError && read.error.missing
    ? <Empty title={t('plan.meterNone')}>{t('plan.meterNoneHint')}</Empty> : <Pending t={t} error={read.error} />
  const { total, shared, sessions } = read.data
  const known = COMPONENTS.map(field => ({ field, value: total[field] })), sum = known.reduce((all, item) => all + (item.value ?? 0), 0)
  return <>
    <div className="dt-plan-usage">
      <div className="dt-plan-usage-total">
        <span className="dt-plan-usage-label">{t('plan.meter.attributed')}</span>
        <strong className="dt-plan-usage-value">{count(t, tokens(total))}</strong>
        <span className="dt-plan-usage-note">{t(total.total_complete ? 'plan.meter.complete' : 'plan.meter.partial')}</span>
      </div>
      <Refresh t={t} busy={read.loading} onClick={read.reload} />
    </div>
    {sum > 0 && <div className="dt-plan-usage-bar" aria-hidden>{known.filter(item => item.value).map(item => <span key={item.field}
      className="dt-plan-usage-part" data-field={item.field} style={{ flexGrow: item.value! }} />)}</div>}
    <KeyValues rows={[
      ...known.map(({ field, value }): [string, ReactNode] => [t(`plan.meter.${field}`), <span className="dt-plan-usage-row" data-field={field}>
        {count(t, value)}</span>]),
      [t('plan.meter.calls'), total.counted_calls === 0 ? t('plan.meter.noCalls') : total.counted_calls.toLocaleString()],
      [t('plan.meter.quality'), valueLabel(t, 'plan.meter.quality', total.quality)],
      [t('plan.meter.sampled'), total.sampled_at ? when(total.sampled_at, t('lang')) : t('empty')],
    ]} />
    {total.unknown.length > 0 && <Hint>{t('plan.meter.unknown', { count: total.unknown.length })}</Hint>}
    <Hint>{t('plan.meter.billing')}</Hint>
    <Block title={t('plan.meter.sessions')}>
      {sessions.length === 0 ? <Hint>{t('plan.meterNone')}</Hint> : <table className="dt-table">
        <thead><tr><th>{t('plan.meter.roles')}</th><th>{t('plan.meter.session')}</th><th>{t('plan.meter.own')}</th></tr></thead>
        <tbody>{sessions.map(session => <tr key={session.session_id}>
          <td>{session.roles.map(role => valueLabel(t, 'plan.meter.role', role)).join(t('listSeparator'))}
            {session.ticket_id === null && session.plan_id === null ? ` · ${t('plan.meter.sharedRow')}` : ''}</td>
          <td><Mono>{session.session_id}</Mono></td>
          <td>{count(t, tokens(session.own))}</td>
        </tr>)}</tbody>
      </table>}
    </Block>
    <Block title={t('plan.meter.shared')}>
      <p className="dt-hint">{t('plan.meter.sharedNote', { tokens: count(t, tokens(shared)) })}</p>
    </Block>
  </>
}
