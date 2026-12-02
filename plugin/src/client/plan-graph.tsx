/**
 * Plan DAG visuals shared by the Hub page and the conversation dock: the lane canvas with its nodes and edges, the filter group,
 * role rings and meters, tone glyphs and the legend. Every state is drawn with a glyph and words beside its color.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent,
  type ReactNode } from 'react'
import { usePoll, type Call } from './api.ts'
import { COMPACT_LAYOUT, layoutPlanGraph, lineage, PLAN_LAYOUT, type PlanLayout } from './plan-layout.ts'
import { deliveredPercent, PLAN_ROLES, PLAN_TONES, planActionText, planNodeDetail, planNodeLabel, planStatusText, planTone, ticketCount, TONE_LABEL,
  type PlanDirectory, type PlanGraph, type PlanNode, type PlanRole, type PlanStatus, type PlanTone, type PlanViewMode } from './plan-model.ts'
import type { T } from './text.ts'

/**
 * The selected view of a Plan, as the host filters it, and the whole current revision as a directory of names, roles and contracts.
 * Both are polled together so the canvas, the rings and the list of who needs a person never describe different moments.
 */
export function usePlanReads(call: Call, planId: string | undefined, view: PlanViewMode, role: PlanRole | undefined, interval = 5_000) {
  const whole = view === 'all' && !role
  const filtered = usePoll(() => planId ? call('GET plans/:id', { id: planId, query: { view, ...role ? { role } : {} } })
    : Promise.resolve(undefined), [call, planId, view, role], interval)
  const all = usePoll(() => planId && !whole ? call('GET plans/:id', { id: planId, query: { view: 'all' } }) : Promise.resolve(undefined),
    [call, planId, whole], interval)
  // A poll keeps its last answer across a change of Plan; an answer for another Plan is never shown.
  const graph = filtered.data?.id === planId ? filtered.data : undefined
  const full = whole ? graph : all.data?.id === planId ? all.data : undefined
  const directory = useMemo<PlanDirectory>(() => new Map((full ?? graph)?.nodes.map(node => [node.id, node]) ?? []), [full, graph])
  const reload = async () => { await Promise.all([filtered.reload(), all.reload()]) }
  return { graph, full, directory, error: filtered.error ?? all.error, reload }
}

/** Focus first, then the whole graph: the default answers who needs a person before showing everything. */
export const viewOptions = (t: T) => [{ value: 'focus' as const, label: t('dock.focus') }, { value: 'all' as const, label: t('dock.all') }]
/** The role filter states each role's ticket count and delivered share, so the filter bar is also the per-role tally. */
export function roleOptions(t: T, stats: PlanGraph['stats'] | undefined) {
  const total = stats ? stats.backend.total + stats.frontend.total : undefined
  return [
    { value: 'all' as const, name: t('plan.roleAllCount', { count: total ?? '—' }),
      label: <span className="dt-plan-role-option">{t('plan.roleAll')}{total !== undefined && <span className="dt-plan-role-count">{total}</span>}</span> },
    ...PLAN_ROLES.map(role => {
      const part = stats?.[role], percent = part ? deliveredPercent(part) : undefined
      return { value: role, name: part ? t('plan.roleCount', { role: t(`dock.${role}`), delivered: part.delivered, total: part.total })
        : t(`dock.${role}`),
      label: <span className="dt-plan-role-option"><RoleGlyph role={role} size={12} />{t(`dock.${role}`)}
        {part && <span className="dt-plan-role-count">{t('plan.ofTotal', part)}</span>}
        <span className="dt-plan-role-bar" aria-hidden><span style={{ width: `${percent ?? 0}%` }} /></span></span> }
    }),
  ]
}

const TONE_PATH: Record<Exclude<PlanTone, 'live'>, string> = {
  attention: 'M12 3.2l8.8 8.8-8.8 8.8L3.2 12zM12 8.2v4.6M12 15.9h.01',
  queued: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.5v4.7l3 1.8',
  blocked: 'M7.5 11V8.2a4.5 4.5 0 0 1 9 0V11M6 11h12v9H6zM12 14.5v2',
  paused: 'M9 6.5v11M15 6.5v11',
  failed: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6',
  delivered: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12.4l2.7 2.7L16.2 9.6',
  idle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 12h7',
}
/** The tone's glyph: a spinning arc while work runs, a still shape for every other state. */
export function ToneGlyph({ tone, size = 14 }: { tone: PlanTone; size?: number }) {
  if (tone === 'live') return <svg className="dt-plan-glyph dt-plan-glyph-spin" width={size} height={size} viewBox="0 0 24 24" aria-hidden>
    <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2.4" />
    <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
  </svg>
  return <svg className="dt-plan-glyph" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={TONE_PATH[tone]} /></svg>
}

/** Backend is drawn as stacked servers, frontend as a browser window, so the role reads without its color or words. */
export function RoleGlyph({ role, size = 13 }: { role: PlanRole; size?: number }) {
  return <svg className="dt-plan-glyph" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={role === 'backend' ? 'M4 4.5h16v6H4zM4 13.5h16v6H4zM7.5 7.5h.01M7.5 16.5h.01'
      : 'M3.5 4.5h17v15h-17zM3.5 9h17M6.5 6.8h.01M9 6.8h.01'} />
  </svg>
}

const STATUS_TONE: Record<PlanStatus, PlanTone> = { 'in-progress': 'live', waiting: 'queued', paused: 'paused', completed: 'delivered' }
/** The Plan-level state from `summary.status` with its glyph; a single waiting node never changes it. */
export function PlanStatusBadge({ t, status, className }: { t: T; status: PlanStatus; className?: string }) {
  return <span className={className ? `dt-plan-status ${className}` : 'dt-plan-status'} data-status={status}>
    <ToneGlyph tone={STATUS_TONE[status]} size={13} />{planStatusText(t, status).label}
  </span>
}

interface FilterOption<V extends string> { value: V; label: ReactNode; name?: string }
/** An exclusive filter as a radio group with roving focus and a sliding thumb under the checked option. */
export function FilterGroup<V extends string>({ label, value, options, onChange, size = 'md' }: {
  label: string; value: V; options: readonly FilterOption<V>[]; onChange: (next: V) => void; size?: 'md' | 'sm'
}) {
  const group = useRef<HTMLDivElement>(null)
  const [thumb, setThumb] = useState<{ left: number; width: number }>()
  const index = options.findIndex(option => option.value === value)
  useLayoutEffect(() => {
    const element = group.current
    if (!element) return
    const measure = () => {
      const checked = element.querySelector<HTMLElement>('[aria-checked="true"]')
      setThumb(checked && checked.offsetWidth ? { left: checked.offsetLeft, width: checked.offsetWidth } : undefined)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [index, options.length])
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = { ArrowRight: index + 1, ArrowDown: index + 1, ArrowLeft: index - 1, ArrowUp: index - 1, Home: 0,
      End: options.length - 1 }
    const next = step[event.key]
    if (next === undefined) return
    event.preventDefault()
    const option = options[(next + options.length) % options.length]!
    if (option.value !== value) onChange(option.value)
    const element = event.currentTarget
    requestAnimationFrame(() => element.querySelector<HTMLElement>('[aria-checked="true"]')?.focus())
  }
  return <div ref={group} role="radiogroup" aria-label={label} className="dt-plan-filter" data-size={size} onKeyDown={move}>
    {thumb && <span className="dt-plan-filter-thumb" aria-hidden style={{ transform: `translateX(${thumb.left}px)`, width: thumb.width }} />}
    {options.map(option => <button key={option.value} type="button" role="radio" aria-checked={option.value === value}
      aria-label={option.name} tabIndex={option.value === value ? 0 : -1} className="dt-plan-filter-option"
      onClick={() => { if (option.value !== value) onChange(option.value) }}>{option.label}</button>)}
  </div>
}

/** Delivered of total for one role as numbers and a bar; the bar is decoration for the numbers beside it. */
export function RoleMeter({ t, role, delivered, total }: { t: T; role: PlanRole; delivered: number; total: number }) {
  const percent = deliveredPercent({ delivered, total })
  return <span className="dt-plan-meter" data-role={role}>
    <span className="dt-plan-meter-head"><RoleGlyph role={role} size={12} />{t(`dock.${role}`)}
      <span className="dt-plan-meter-value">{t('plan.ofTotal', { delivered, total })}</span></span>
    <span className="dt-plan-meter-track" aria-hidden><span className="dt-plan-meter-fill" style={{ width: `${percent ?? 0}%` }} /></span>
  </span>
}

const RING_ORDER: readonly PlanTone[] = ['delivered', 'live', 'attention', 'queued', 'blocked', 'paused', 'failed', 'idle']
/**
 * One role's progress ring: an arc per state in reading order, starting with the delivered share.
 * Without the full node list the ring shows the delivered share of `stats` alone instead of guessing the rest.
 */
export function RoleRing({ t, role, delivered, total, nodes }: {
  t: T; role: PlanRole; delivered: number; total: number; nodes?: readonly PlanNode[] | undefined
}) {
  const radius = 29, length = 2 * Math.PI * radius, percent = deliveredPercent({ delivered, total })
  const counts = nodes && nodes.length === total ? RING_ORDER.map(tone => ({ tone, count: nodes.filter(node => planTone(node) === tone).length }))
    .filter(item => item.count > 0) : [{ tone: 'delivered' as const, count: delivered }]
  const gap = counts.length > 1 ? 2.2 : 0
  let offset = 0
  return <div className="dt-plan-ring" data-role={role}>
    <span className="dt-plan-ring-dial" aria-hidden>
      <svg viewBox="0 0 72 72" width="72" height="72">
        <circle className="dt-plan-ring-track" cx="36" cy="36" r={radius} />
        {total > 0 && counts.map(({ tone, count }) => {
          const span = Math.max(0, count / total * length - gap)
          const arc = <circle key={tone} className="dt-plan-ring-arc" data-tone={tone} cx="36" cy="36" r={radius}
            strokeDasharray={`${span} ${length - span}`} strokeDashoffset={-offset} />
          offset += count / total * length
          return arc
        })}
      </svg>
      <span className="dt-plan-ring-center"><RoleGlyph role={role} size={15} /></span>
    </span>
    <span className="dt-plan-ring-copy">
      <span className="dt-plan-ring-label">{t(`dock.${role}`)}<span className="dt-plan-ring-count">{ticketCount(t, total)}</span></span>
      <span className="dt-plan-ring-value"><strong>{delivered}</strong><span>/{total}</span></span>
      <span className="dt-plan-ring-percent">{percent === undefined ? t('plan.roleEmpty') : t('plan.deliveredPercent', { percent })}</span>
    </span>
  </div>
}

/** The tones present in the view, each with its glyph and words. */
export function Legend({ t, tones }: { t: T; tones: readonly PlanTone[] }) {
  if (!tones.length) return null
  return <ul className="dt-plan-legend" aria-label={t('plan.legend')}>
    {PLAN_TONES.filter(tone => tones.includes(tone)).map(tone => <li key={tone} className="dt-plan-legend-item" data-tone={tone}>
      <ToneGlyph tone={tone} size={12} />{t(TONE_LABEL[tone])}
    </li>)}
  </ul>
}

type EdgeState = 'done' | 'feed' | 'live' | 'attention' | 'failed' | 'waiting'
const EDGE_STATES: readonly EdgeState[] = ['done', 'feed', 'live', 'attention', 'failed', 'waiting']
/** An edge carries its prerequisite's state toward the dependent: delivered work feeding a running node flows. */
function edgeState(source: PlanNode | undefined, target: PlanNode | undefined): EdgeState {
  const from = source ? planTone(source) : 'idle', to = target ? planTone(target) : 'idle'
  if (from === 'delivered') return to === 'live' ? 'feed' : 'done'
  if (from === 'live' || from === 'queued') return 'live'
  if (from === 'attention') return 'attention'
  if (from === 'failed') return 'failed'
  return 'waiting'
}

/** Relative times on the cards stay current between polls. */
function useMinute() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer) }, [])
  return now
}

const MIN_ZOOM = 0.4, MAX_ZOOM = 1.6
const clampZoom = (value: number) => Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 100) / 100

/** Arrow keys walk the graph: left and right follow edges to the nearest prerequisite or dependent, up and down stay in the column. */
function neighbour(layout: PlanLayout, id: string, key: string): string | undefined {
  const point = layout.positions.get(id)!, column = layout.columns.get(id)!
  const nearest = (ids: readonly string[]) => [...ids].sort((a, b) => Math.abs(layout.positions.get(a)!.y - point.y)
    - Math.abs(layout.positions.get(b)!.y - point.y))[0]
  const inColumn = (target: number) => layout.order.filter(item => layout.columns.get(item) === target)
  switch (key) {
    case 'ArrowRight': return nearest(layout.outgoing.get(id)!) ?? nearest(inColumn(column + 1))
    case 'ArrowLeft': return nearest(layout.incoming.get(id)!) ?? nearest(inColumn(column - 1))
    case 'ArrowDown': case 'ArrowUp': {
      const same = inColumn(column), index = same.indexOf(id)
      return same[index + (key === 'ArrowDown' ? 1 : -1)]
    }
    case 'Home': return layout.order[0]
    case 'End': return layout.order.at(-1)
    default: return undefined
  }
}

export interface PlanCanvasProps {
  graph: PlanGraph
  directory: PlanDirectory
  t: T
  selected?: string | undefined
  onSelect: (id: string) => void
  label: string
  /** Shown instead of the board when the view has no nodes. */
  empty?: ReactNode
  compact?: boolean
  /** Fill the parent's height instead of fitting the content, as the full-screen view does. */
  fill?: boolean
}

/** The Plan DAG: one node per Ticket, one edge per visible dependency, lanes by role and columns by dependency depth. */
export function PlanCanvas({ graph, directory, t, selected, onSelect, label, empty, compact = false, fill = false }: PlanCanvasProps) {
  const layout = useMemo(() => layoutPlanGraph(graph, compact ? COMPACT_LAYOUT : PLAN_LAYOUT), [graph, compact])
  const nodes = useMemo(() => new Map(graph.nodes.map(node => [node.id, node])), [graph.nodes])
  const uid = useId().replace(/[^\w-]/g, '')
  useMinute()
  const viewport = useRef<HTMLDivElement>(null)
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const [hover, setHover] = useState<string>()
  const [zoom, setZoom] = useState(1)
  const [panning, setPanning] = useState(false)
  const [frame, setFrame] = useState(0)
  const anchor = useRef<{ x: number; y: number; px: number; py: number; from: number }>(undefined)
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean }>(undefined)
  const emphasis = hover ?? (selected && layout.positions.has(selected) ? selected : undefined)
  const lit = useMemo(() => emphasis ? lineage(layout, emphasis) : undefined, [layout, emphasis])
  const shape = layout.order.join('\u0000')
  /**
   * The first reading fits the width but never shrinks cards below a readable scale; a wider graph pans instead.
   * `whole` is the Fit button: width and height, for an overview of every node.
   */
  const fit = (whole = false) => {
    const element = viewport.current
    if (!element?.clientWidth) return 1
    const width = (element.clientWidth - 8) / layout.width
    const height = whole && element.clientHeight ? (element.clientHeight - 8) / layout.height : 1
    return clampZoom(Math.max(whole ? MIN_ZOOM : compact ? 0.74 : 0.62, Math.min(1, width, height)))
  }
  // A new set of visible nodes starts fitted to the viewport width; polls with the same nodes keep the reader's zoom.
  useLayoutEffect(() => { setZoom(fit()) }, [shape]) // eslint-disable-line react-hooks/exhaustive-deps
  // Lanes span the whole viewport and the graph sits centered between their edges.
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = () => setFrame(element.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [graph.nodes.length > 0])
  useLayoutEffect(() => {
    const element = viewport.current, pending = anchor.current
    if (!element || !pending) return
    anchor.current = undefined
    element.scrollLeft = pending.px * zoom / pending.from - pending.x
    element.scrollTop = pending.py * zoom / pending.from - pending.y
  }, [zoom])
  const zoomTo = (next: number, at?: { x: number; y: number }) => {
    const element = viewport.current
    const target = clampZoom(next)
    if (!element || target === zoom) { setZoom(target); return }
    const x = at?.x ?? element.clientWidth / 2, y = at?.y ?? element.clientHeight / 2
    anchor.current = { x, y, px: element.scrollLeft + x, py: element.scrollTop + y, from: zoom }
    setZoom(target)
  }
  const zoomRef = useRef(zoomTo)
  zoomRef.current = zoomTo
  // Ctrl or Cmd with the wheel zooms around the pointer; React's wheel listener is passive, so this one is native.
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const box = element.getBoundingClientRect()
      zoomRef.current(Number(element.dataset.zoom) * (event.deltaY < 0 ? 1.12 : 1 / 1.12), { x: event.clientX - box.left, y: event.clientY - box.top })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [graph.nodes.length > 0])
  const startPan = (event: PointerEvent<HTMLDivElement>) => {
    const element = viewport.current
    if (!element || event.button !== 0 || (event.target as Element).closest('button, a, summary')) return
    drag.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop, moved: false }
  }
  const pan = (event: PointerEvent<HTMLDivElement>) => {
    const element = viewport.current, state = drag.current
    if (!element || !state) return
    const dx = event.clientX - state.x, dy = event.clientY - state.y
    if (!state.moved && Math.hypot(dx, dy) < 4) return
    if (!state.moved) { state.moved = true; element.setPointerCapture?.(event.pointerId); setPanning(true) }
    element.scrollLeft = state.left - dx
    element.scrollTop = state.top - dy
  }
  const endPan = () => { drag.current = undefined; setPanning(false) }
  const walk = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const next = neighbour(layout, id, event.key)
    if (!next) return
    event.preventDefault()
    buttons.current.get(next)?.focus()
  }

  if (graph.nodes.length === 0) return <div className="dt-dag" data-compact={compact || undefined} data-fill={fill || undefined}>
    <div className="dt-dag-viewport dt-dag-viewport-empty" role="region" aria-label={label}>{empty}</div>
  </div>

  const glow = layout.order.filter(id => ['live', 'attention'].includes(planTone(nodes.get(id)!)))
  const center = glow.length ? glow.reduce((sum, id) => ({ x: sum.x + layout.positions.get(id)!.x, y: sum.y + layout.positions.get(id)!.y }),
    { x: 0, y: 0 }) : undefined
  const size = layout.size
  const tones = [...new Set(graph.nodes.map(planTone))]
  const board = Math.max(layout.width, frame > 0 ? (frame - 1) / zoom : 0), shift = (board - layout.width) / 2
  return <div className="dt-dag" data-compact={compact || undefined} data-fill={fill || undefined}>
    <div className="dt-dag-frame">
    <div ref={viewport} className="dt-dag-viewport" role="region" aria-label={label} data-zoom={zoom} data-panning={panning || undefined}
      onPointerDown={startPan} onPointerMove={pan} onPointerUp={endPan} onPointerCancel={endPan}>
      <div className="dt-dag-stage" style={{ width: board * zoom, height: layout.height * zoom }}>
        <div className="dt-dag-board" style={{ width: board, height: layout.height, transform: `scale(${zoom})` }}>
          {layout.lanes.map(lane => <div key={lane.role} className="dt-dag-lane" data-role={lane.role}
            style={{ top: lane.top, height: lane.height }}>
            <span className="dt-dag-lane-label"><RoleGlyph role={lane.role} size={12} />{t(`dock.${lane.role}`)}
              <span className="dt-dag-lane-count">{t('plan.ofTotal', graph.stats[lane.role])}</span></span>
          </div>)}
          <div className="dt-dag-content" data-glow={center ? true : undefined} style={{ width: layout.width, height: layout.height,
            transform: `translateX(${shift}px)`, ...center ? { '--dt-glow-x': `${center.x / glow.length + size.nodeWidth / 2}px`,
              '--dt-glow-y': `${center.y / glow.length + size.nodeHeight / 2}px` } : {} } as CSSProperties}>
          <svg className="dt-dag-edges" width={layout.width} height={layout.height} aria-hidden="true">
            <defs>{EDGE_STATES.map(state => <g key={state} className="dt-dag-marker" data-edge={state}>
              <marker id={`${uid}-end-${state}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7"
                markerUnits="userSpaceOnUse" orient="auto">
                <path d="M1.5 1.5L9 5l-7.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
                  strokeLinejoin="round" />
              </marker>
              <marker id={`${uid}-start-${state}`} viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6"
                markerUnits="userSpaceOnUse">
                <circle cx="5" cy="5" r="3.2" fill="currentColor" />
              </marker>
            </g>)}</defs>
            {layout.edges.map(edge => {
              const state = edgeState(nodes.get(edge.from), nodes.get(edge.to))
              const shaped = { d: edge.path, style: { d: `path('${edge.path}')` } as CSSProperties }
              const on = lit?.has(edge.from) && lit.has(edge.to)
              return <g key={`${edge.from}:${edge.to}`} className="dt-dag-edge" data-edge={state} data-lit={on || undefined}
                data-dim={lit && !on ? true : undefined}>
                <path className="dt-dag-edge-line" {...shaped} markerStart={`url(#${uid}-start-${state})`} markerEnd={`url(#${uid}-end-${state})`} />
                {(state === 'feed' || state === 'live' || state === 'attention') && <path className="dt-dag-edge-flow" {...shaped} />}
              </g>
            })}
          </svg>
          {layout.order.map(id => {
            const node = nodes.get(id)!, point = layout.positions.get(id)!, tone = planTone(node)
            const detail = planNodeDetail(t, node, directory)
            const column = layout.columns.get(id)!
            const meta = t('plan.cardMeta', { criteria: node.acceptance.length, count: node.blockedBy.length })
            return <div key={id} className="dt-dag-slot" style={{ transform: `translate(${point.x}px, ${point.y}px)`,
              width: size.nodeWidth, height: size.nodeHeight, '--dt-dag-delay': `${column * 70 + (point.y / size.nodeHeight) * 18}ms` } as CSSProperties}>
              <button ref={element => { if (element) buttons.current.set(id, element); else buttons.current.delete(id) }} type="button"
                className="dt-dag-node" data-tone={tone} data-role={node.role} data-selected={selected === id || undefined}
                data-dim={lit && !lit.has(id) ? true : undefined} aria-current={selected === id || undefined}
                aria-label={planNodeLabel(t, node, directory)} title={node.title}
                onClick={() => { if (!drag.current?.moved) onSelect(id) }} onKeyDown={event => walk(event, id)}
                onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(undefined)}
                onFocus={() => setHover(id)} onBlur={() => setHover(undefined)}>
                <span className="dt-dag-node-head">
                  <span className="dt-dag-role"><RoleGlyph role={node.role} size={11} />{t(`dock.${node.role}`)}</span>
                  <span className="dt-dag-node-id">{id}</span>
                </span>
                <span className="dt-dag-node-title">{node.title}</span>
                <span className="dt-dag-node-state"><ToneGlyph tone={tone} size={12} />{planActionText(t, node, directory)}</span>
                <span className="dt-dag-node-detail" data-wait={detail && (tone === 'attention' || tone === 'blocked') ? true : undefined}>
                  {detail ?? meta}</span>
                {tone === 'live' && <span className="dt-dag-node-progress" aria-hidden />}
              </button>
            </div>
          })}
          </div>
        </div>
      </div>
    </div>
    <div className="dt-dag-tools" role="group" aria-label={t('plan.zoomControls')}>
      <button type="button" className="dt-dag-tool" aria-label={t('plan.zoomOut')} title={t('plan.zoomOut')}
        disabled={zoom <= MIN_ZOOM} onClick={() => zoomTo(zoom - 0.1)}>−</button>
      <span className="dt-dag-zoom" aria-live="polite">{Math.round(zoom * 100)}%</span>
      <button type="button" className="dt-dag-tool" aria-label={t('plan.zoomIn')} title={t('plan.zoomIn')}
        disabled={zoom >= MAX_ZOOM} onClick={() => zoomTo(zoom + 0.1)}>+</button>
      <button type="button" className="dt-dag-tool dt-dag-tool-text" onClick={() => zoomTo(fit(true))}>{t('plan.zoomFit')}</button>
    </div>
    </div>
    {!compact && <Legend t={t} tones={tones} />}
  </div>
}

/** The directed dependencies as text, for reading without the drawing. */
export function EdgeList({ t, graph, directory }: { t: T; graph: PlanGraph; directory: PlanDirectory }) {
  const edges = graph.edges.filter(edge => graph.nodes.some(node => node.id === edge.from) && graph.nodes.some(node => node.id === edge.to))
  if (!edges.length) return null
  const name = (id: string) => directory.get(id)?.title ?? graph.nodes.find(node => node.id === id)?.title ?? id
  return <details className="dt-plan-edges">
    <summary>{t('dock.edges')}<span className="dt-plan-edges-count">{edges.length}</span></summary>
    <ul>{edges.map(edge => <li key={`${edge.from}:${edge.to}`}>{name(edge.from)} → {name(edge.to)}</li>)}</ul>
  </details>
}
