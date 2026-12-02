/**
 * The Hub's Plan page — the Plan Observatory. A hero states the Plan's own status, each role's delivered share and who needs a person;
 * the focus and role filters drive the lane canvas; a node opens its drawer; documents open in a separate Doc Tree sheet.
 * The route keeps the Plan, the filters and the selected node, so a refresh or a link reopens the same reading.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { usePoll, type Call } from './api.ts'
import { Button, Icon, useLayer } from './controls.tsx'
import { DocTreeDock } from './conversation-dock.tsx'
import { EdgeList, FilterGroup, PlanCanvas, PlanStatusBadge, roleOptions, RoleRing, ToneGlyph, usePlanReads, viewOptions } from './plan-graph.tsx'
import { PLAN_ROLES, planActionText, planNodeDetail, planStatusText, planTone, ticketCount, type PlanDirectory, type PlanGraph,
  type PlanRole, type PlanViewMode } from './plan-model.ts'
import { PlanNodeSheet, type PlanDocTarget } from './plan-node.tsx'
import { usePanel } from './provider.tsx'
import type { Route } from './route.ts'
import type { T } from './text.ts'

export type PlanRoute = Extract<Route, { page: 'plan' }>
type Query = NonNullable<PlanRoute['query']>
const CATALOG = 100

function Counter({ tone, value, label }: { tone: 'live' | 'attention' | 'delivered'; value: ReactNode; label: string }) {
  return <div className="dt-plan-counter" data-tone={tone}>
    <ToneGlyph tone={tone} size={14} />
    <strong className="dt-plan-counter-value">{value}</strong>
    <span className="dt-plan-counter-label">{label}</span>
  </div>
}

/** The top of the page answers three things before the graph: the Plan's state, each role's progress, and where a person is needed. */
function Hero({ t, graph, directory, full, plans, onSelect }: {
  t: T; graph: PlanGraph; directory: PlanDirectory; full: PlanGraph | undefined; plans: ReactNode; onSelect: (id: string) => void
}) {
  const { stats, summary } = graph
  const total = stats.backend.total + stats.frontend.total, delivered = stats.backend.delivered + stats.frontend.delivered
  const needs = [...directory.values()].filter(node => planTone(node) === 'attention')
  const status = planStatusText(t, summary.status)
  return <section className="dt-plan-hero" data-status={summary.status} aria-labelledby="dt-plan-title">
    <div className="dt-plan-hero-top">
      <div className="dt-plan-hero-name">
        <span className="dt-plan-eyebrow"><span className="dt-plan-beacon" aria-hidden />{t('plan.eyebrow')}
          <span className="dt-plan-eyebrow-id">{graph.id}</span></span>
        <h2 id="dt-plan-title" className="dt-plan-title">{graph.goal || graph.id}</h2>
        <p className="dt-plan-meta">{t('plan.revision', { revision: graph.revision })}<span aria-hidden> · </span>
          {ticketCount(t, total, true)}<span aria-hidden> · </span><span className="dt-mono">{graph.specId}</span></p>
      </div>
      <div className="dt-plan-hero-state">
        {plans}
        <PlanStatusBadge t={t} status={summary.status} className="dt-plan-status-lg" />
        <p className="dt-plan-status-hint">{status.hint}</p>
      </div>
    </div>
    <div className="dt-plan-hero-metrics">
      {PLAN_ROLES.map(role => <RoleRing key={role} t={t} role={role} {...stats[role]}
        nodes={full?.nodes.filter(node => node.role === role)} />)}
      <div className="dt-plan-counters">
        <Counter tone="live" value={summary.running} label={t('plan.running')} />
        <Counter tone="attention" value={summary.awaitingHuman} label={t('plan.awaitingHuman')} />
        <Counter tone="delivered" value={<>{delivered}<small>/{total}</small></>} label={t('plan.delivered')} />
      </div>
    </div>
    {needs.length > 0 && <div className="dt-plan-needs" role="group" aria-label={t('plan.needsYou')}>
      <span className="dt-plan-needs-title"><ToneGlyph tone="attention" size={14} />{t('plan.needsYou')}</span>
      <ul className="dt-plan-needs-list">{needs.map(node => <li key={node.id}>
        <button type="button" className="dt-plan-need" onClick={() => onSelect(node.id)}>
          <span className="dt-plan-need-title">{node.title}</span>
          <span className="dt-plan-need-action">{planActionText(t, node, directory)}</span>
          {planNodeDetail(t, node, directory) && <span className="dt-plan-need-detail">{planNodeDetail(t, node, directory)}</span>}
          <span className="dt-plan-need-go">{t('plan.inspect')}<Icon name="chevron-right" size={13} /></span>
        </button>
      </li>)}</ul>
    </div>}
  </section>
}

/** An empty view explains which filter emptied it and offers the one step that shows nodes again. */
function EmptyView({ t, view, role, onView, onRole }: {
  t: T; view: PlanViewMode; role: PlanRole | undefined; onView: (view: PlanViewMode) => void; onRole: (role: PlanRole | undefined) => void
}) {
  const [title, hint, action] = role ? [t('plan.emptyRole', { role: t(`dock.${role}`) }), t('plan.emptyRoleHint'),
    <Button key="role" size="sm" variant="outline" onClick={() => onRole(undefined)}>{t('plan.showAllRoles')}</Button>]
    : view === 'focus' ? [t('plan.emptyFocus'), t('plan.emptyFocusHint'),
      <Button key="view" size="sm" variant="outline" onClick={() => onView('all')}>{t('plan.showAll')}</Button>]
      : [t('plan.emptyGraph'), t('plan.emptyGraphHint'), null]
  return <div className="dt-dag-empty" role="status">
    <svg className="dt-dag-empty-art" width="132" height="72" viewBox="0 0 132 72" fill="none" aria-hidden>
      <rect x="2" y="8" width="40" height="24" rx="7" />
      <rect x="90" y="4" width="40" height="24" rx="7" strokeDasharray="3 4" />
      <rect x="90" y="44" width="40" height="24" rx="7" strokeDasharray="3 4" />
      <path d="M42 20c26 0 22-4 48-4M42 20c26 0 22 36 48 36" strokeDasharray="2 4" />
      <circle cx="42" cy="20" r="2.5" />
    </svg>
    <p className="dt-dag-empty-title">{title}</p>
    <p className="dt-hint">{hint}</p>
    {action}
  </div>
}

/** The Doc Tree opened from a node: its own entrance beside the graph, never drawn into it. */
function DocSheet({ call, t, target, onClose }: { call: Call; t: T; target: PlanDocTarget; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null)
  useLayer(panel, true, onClose)
  return createPortal(<div className="dt-plan-overlay dt-plan-overlay-doc" role="presentation">
    <div className="dt-plan-overlay-mask" aria-hidden="true" onClick={onClose} />
    <aside ref={panel} className="dt-plan-sheet dt-plan-docsheet" data-variant="drawer" role="dialog" aria-modal="true"
      aria-label={t('dock.docTitle')} tabIndex={-1}>
      <header className="dt-plan-sheet-head">
        <div className="dt-plan-sheet-bar">
          <span className="dt-plan-sheet-role"><Icon name="hash" size={12} />{t('plan.tab.docs')}</span>
          {target.path && <span className="dt-plan-sheet-id">{target.path}</span>}
          <span className="dt-plan-sheet-tools"><button type="button" className="dt-plan-icon" aria-label={t('close')} title={t('close')}
            onClick={onClose}><Icon name="close" size={14} /></button></span>
        </div>
      </header>
      <div className="dt-plan-sheet-scroll"><DocTreeDock call={call} t={t} {...target} /></div>
    </aside>
  </div>, document.body)
}

/** The canvas over the whole window, with the filters at hand; a node still opens its drawer above it. */
function FullScreen({ t, graph, directory, view, role, selected, onView, onRole, onSelect, onClose, title }: {
  t: T; graph: PlanGraph; directory: PlanDirectory; view: PlanViewMode; role: PlanRole | undefined; selected: string | undefined
  onView: (view: PlanViewMode) => void; onRole: (role: PlanRole | undefined) => void; onSelect: (id: string) => void; onClose: () => void
  title: string
}) {
  const panel = useRef<HTMLDivElement>(null)
  useLayer(panel, true, onClose)
  return createPortal(<div ref={panel} className="dt-plan-fullscreen" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
    <header className="dt-plan-fullscreen-head">
      <div className="dt-plan-fullscreen-name">
        <span className="dt-plan-eyebrow"><span className="dt-plan-beacon" aria-hidden />{t('plan.eyebrow')}</span>
        <strong>{title}</strong>
      </div>
      <PlanStatusBadge t={t} status={graph.summary.status} />
      <span className="dt-plan-toolbar-gap" />
      <FilterGroup label={t('plan.viewFilter')} value={view} options={viewOptions(t)} onChange={onView} />
      <FilterGroup label={t('plan.roleFilter')} value={role ?? 'all'} options={roleOptions(t, graph.stats)}
        onChange={next => onRole(next === 'all' ? undefined : next)} />
      <Button size="sm" variant="outline" icon={<Icon name="close" size={14} />} onClick={onClose}>{t('plan.exitFullscreen')}</Button>
    </header>
    <div className="dt-plan-fullscreen-body">
      <PlanCanvas graph={graph} directory={directory} t={t} selected={selected} onSelect={onSelect} label={t('plan.graph')} fill
        empty={<EmptyView t={t} view={view} role={role} onView={onView} onRole={onRole} />} />
    </div>
  </div>, document.body)
}

export function PlanPage({ route }: { route: PlanRoute }) {
  const { t, call, navigate } = usePanel()
  const query: Query = route.query ?? {}
  const view = query.view ?? 'focus', role = query.role, node = query.node
  const catalog = usePoll(() => call('GET plans', { query: { limit: CATALOG } }), [call], 15_000)
  const project = usePoll(() => call('GET project/conversation'), [call], 30_000)
  const items = catalog.data?.items ?? []
  const known = (id: string | null | undefined) => !!id && items.some(item => item.id === id)
  const fallback = known(project.data?.planId) ? project.data!.planId! : items[0]?.id
  const planId = known(route.id) ? route.id : fallback
  const { graph, full, directory, error, reload } = usePlanReads(call, planId, view, role)
  const [doc, setDoc] = useState<PlanDocTarget>()
  const [fullscreen, setFullscreen] = useState(false)
  const update = (patch: Partial<Query>, id = planId) => {
    const next = Object.fromEntries(Object.entries({ ...query, ...patch }).filter(([, value]) => value !== undefined)) as Query
    navigate({ page: 'plan', ...id ? { id } : {}, ...Object.keys(next).length ? { query: next } : {} }, true)
  }
  const select = (id: string | undefined) => update({ node: id })
  // A Ticket link names its Ticket, not its node: once the whole revision is read, the node that claimed it is selected.
  useEffect(() => {
    if (!query.ticket || !full) return
    const match = full.nodes.find(item => item.claim?.ticketId === query.ticket)
    update({ ticket: undefined, node: match?.id ?? node })
  }, [query.ticket, full]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!catalog.data) return <div className="dt-plan-page">
    {catalog.error ? <p className="dt-error" role="alert">{catalog.error.message}</p> : <PlanSkeleton t={t} />}
  </div>
  if (items.length === 0) return <div className="dt-plan-page">
    <section className="dt-plan-blank">
      <svg className="dt-plan-blank-art" width="176" height="96" viewBox="0 0 176 96" fill="none" aria-hidden>
        <rect x="4" y="14" width="48" height="28" rx="8" /><rect x="4" y="54" width="48" height="28" rx="8" strokeDasharray="3 4" />
        <rect x="124" y="34" width="48" height="28" rx="8" strokeDasharray="3 4" />
        <path d="M52 28c36 0 36 20 72 20M52 68c36 0 36-20 72-20" strokeDasharray="2 5" />
      </svg>
      <h2 className="dt-plan-blank-title">{t('plan.none')}</h2>
      <p className="dt-hint">{t('plan.noneHint')}</p>
      <Button size="sm" variant="outline" icon={<Icon name="refresh" size={14} />} onClick={() => { void catalog.reload() }}>
        {t('refreshLabel')}</Button>
    </section>
  </div>

  const plans = items.length > 1 && <label className="dt-plan-picker">
    <span className="dt-plan-picker-label">{t('dock.planSelect')}</span>
    <select className="dt-select" value={planId} onChange={event => update({ node: undefined, ticket: undefined }, event.currentTarget.value)}>
      {items.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
    </select>
  </label>
  const onView = (next: PlanViewMode) => update({ view: next === 'focus' ? undefined : next })
  const onRole = (next: PlanRole | undefined) => update({ role: next })
  const total = graph ? graph.stats.backend.total + graph.stats.frontend.total : 0
  return <div className="dt-plan-page">
    {route.id && !known(route.id) && <p className="dt-plan-notice" role="status">{t('plan.missingPlan', { id: route.id })}</p>}
    {catalog.data.total > items.length && <p className="dt-plan-notice">{t('plan.catalogPartial', { shown: items.length, total: catalog.data.total })}</p>}
    {graph ? <Hero t={t} graph={graph} directory={directory} full={full} plans={plans} onSelect={select} /> : <PlanSkeleton t={t} error={error} />}
    {graph && <section className="dt-plan-stage" aria-label={t('plan.graph')}>
      <div className="dt-plan-toolbar">
        <FilterGroup label={t('plan.viewFilter')} value={view} options={viewOptions(t)} onChange={onView} />
        <FilterGroup label={t('plan.roleFilter')} value={role ?? 'all'} options={roleOptions(t, graph.stats)}
          onChange={next => onRole(next === 'all' ? undefined : next)} />
        <span className="dt-plan-toolbar-gap" />
        <span className="dt-plan-toolbar-count">{t('plan.inView', { count: graph.nodes.length, total })}</span>
        <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={14} />} aria-label={t('refreshLabel')} title={t('refreshLabel')}
          onClick={() => { void reload(); void catalog.reload() }} />
        <Button size="sm" variant="outline" icon={<Icon name="external" size={14} />} onClick={() => setFullscreen(true)}>
          {t('plan.fullscreen')}</Button>
      </div>
      <p className="dt-plan-view-hint">{t(view === 'focus' ? 'plan.focusHint' : 'plan.allHint')}</p>
      {error && <p className="dt-error" role="alert">{error.message}</p>}
      <PlanCanvas graph={graph} directory={directory} t={t} selected={node} onSelect={select} label={t('plan.graph')}
        empty={<EmptyView t={t} view={view} role={role} onView={onView} onRole={onRole} />} />
      <EdgeList t={t} graph={graph} directory={directory} />
    </section>}
    {graph && fullscreen && <FullScreen t={t} graph={graph} directory={directory} view={view} role={role} selected={node} onView={onView}
      onRole={onRole} onSelect={select} onClose={() => setFullscreen(false)} title={graph.goal || graph.id} />}
    {planId && node && <PlanNodeSheet key={planId} call={call} t={t} planId={planId} nodeId={node} directory={directory} onSelect={select}
      onClose={() => select(undefined)} onOpenDoc={setDoc} onOpenTicket={id => navigate({ page: 'execution', id })}
      onChanged={() => { void reload() }} />}
    {doc && <DocSheet call={call} t={t} target={doc} onClose={() => setDoc(undefined)} />}
  </div>
}

/** The page's shape while the first read is on its way, so the layout does not jump when it lands. */
function PlanSkeleton({ t, error }: { t: T; error?: Error | undefined }) {
  return <div className="dt-plan-skeleton" role="status" aria-label={t('loading')}>
    {error ? <p className="dt-error" role="alert">{error.message}</p> : <>
      <span className="dt-plan-skeleton-line" data-size="sm" /><span className="dt-plan-skeleton-line" data-size="lg" />
      <span className="dt-plan-skeleton-row"><span className="dt-plan-skeleton-ring" /><span className="dt-plan-skeleton-ring" />
        <span className="dt-plan-skeleton-line" data-size="md" /></span>
      <span className="dt-plan-skeleton-board" />
    </>}
  </div>
}
