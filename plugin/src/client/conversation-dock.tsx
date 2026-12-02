/** Read-only Plan and committed Doc Tree previews for the native conversation dock. */
import { decodeHTML } from 'entities'
import GithubSlugger from 'github-slugger'
import { Marked, Parser, type Token, type Tokens } from 'marked'
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { ApiError, type Call } from './api.ts'
import { Button, Pill, Tag } from './controls.tsx'
import { errorText, type T } from './text.ts'
import { Hint, KeyValues, Section } from './widgets.tsx'

type DockProps = { call: Call; t: T }
type Read<T> = { data: T; error?: never } | { error: unknown; data?: never }
type Loader<T> = (current: () => boolean) => Promise<T>

/** A result belongs to exactly one request, including across prop changes before effect cleanup. */
function useRead<T>(load: Loader<T> | undefined): Read<T> | undefined {
  const [result, setResult] = useState<{ load: Loader<T>; value: Read<T> }>()
  useEffect(() => {
    if (!load) return
    let active = true
    void (async () => {
      try {
        const data = await load(() => active)
        if (active) setResult({ load, value: { data } })
      } catch (error) {
        if (active) setResult({ load, value: { error } })
      }
    })()
    return () => { active = false }
  }, [load])
  return result?.load === load ? result?.value : undefined
}

function ReadNotice({ result, t }: { result: Read<unknown> | undefined; t: T }) {
  if (!result) return <p className="dt-hint" role="status">{t('loading')}</p>
  return 'error' in result ? <p className="dt-error" role="alert">{errorText(result.error)}</p> : null
}

const dockStyle = { padding: 12, overflowWrap: 'anywhere' } as const
const roles = ['backend', 'frontend'] as const
const nodeLabels = {
  answer: 'stage.answer', review: 'stage.review', blocked: 'stage.blocked', failed: 'stage.failed', delivery: 'stage.delivery',
  queued: 'stage.queued', running: 'stage.working', idle: 'stage.idle', delivered: 'planDelivery.status.delivered', stopped: 'report.stopped',
  claimed: 'dock.claimed', 'waiting-for-slot': 'dock.waiting-for-slot', launch: 'dock.launch', resume: 'dock.resume',
  diagnose: 'dock.diagnose', reassigned: 'dock.reassigned', credential: 'dock.credential', 'awaiting-delivery': 'dock.awaiting-delivery',
  'quota-paused': 'dock.quota-paused', 'waiting-for-budget': 'dock.waiting-for-budget', stalled: 'dock.stalled', paused: 'dock.paused',
  superseded: 'dock.superseded', predecessors: 'dock.predecessors', 'superseded-writers': 'dock.superseded-writers',
  'plan-control': 'dock.plan-control', 'invalid-ticket-binding': 'dock.invalid-ticket-binding', 'unverified-delivery': 'dock.unverified-delivery',
} as const
const planLabels = { 'in-progress': 'stage.working', waiting: 'dock.waiting', paused: 'dock.paused', completed: 'outcome.completed' } as const

type Catalog = ApiResponse<'GET plans'>
type PlanGraph = ApiResponse<'GET plans/:id'>
type PlanNode = ApiResponse<'GET plans/:id/nodes/:nodeId'>

/** A Plan's filtered DAG and node evidence in the conversation dock. An unpinned dock can pick any registered Plan. */
export function PlanDock({ call, t, planId, nodeId }: DockProps & { planId?: string; nodeId?: string }) {
  const [selection, setSelection] = useState<string>()
  const [catalog, setCatalog] = useState<{ offset: number; earlier: Catalog['items'] }>({ offset: 0, earlier: [] })
  const [refresh, setRefresh] = useState(0)
  const loadCatalog = useCallback(() => call('GET plans', { query: { offset: catalog.offset } }), [call, catalog.offset, refresh])
  const page = useRead(planId === undefined ? loadCatalog : undefined)
  const items = page?.data && catalog.earlier.length ? [...catalog.earlier, ...page.data.items] : page?.data?.items ?? catalog.earlier
  const id = planId ?? selection ?? items[0]?.id
  const next = page?.data?.next_offset
  return <div className="dt-embedded" style={dockStyle}><Section title={t('dock.planTitle')}
    action={<Button size="sm" onClick={() => { if (id) setSelection(id); setRefresh(value => value + 1) }}>
      {t('refreshLabel')}
    </Button>}>
    {planId === undefined && <>
      <ReadNotice t={t} result={page} />
      {items.length > 0 && <label className="dt-field">{t('dock.planSelect')}
        <select className="dt-select" value={id} onChange={event => setSelection(event.currentTarget.value)}>
          {items.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
        </select>
      </label>}
      {page?.data && !items.length && <Hint>{t('progressEmpty')}</Hint>}
      {next != null && <div><Button size="sm" variant="outline" onClick={() => setCatalog({ offset: next, earlier: items })}>
        {t('loadMore')}
      </Button></div>}
    </>}
    {id && <PlanView key={id} call={call} t={t} id={id} refresh={refresh} {...planId !== undefined && nodeId !== undefined ? { nodeId } : {}} />}
  </Section></div>
}

function PlanView({ call, t, id, nodeId, refresh }: DockProps & { id: string; nodeId?: string; refresh: number }) {
  const [view, setView] = useState<'focus' | 'all'>('focus')
  const [role, setRole] = useState<PlanNode['role']>()
  const [node, setNode] = useState(nodeId)
  // A refresh is an explicit request for both the current graph and the selected node evidence.
  const readGraph = useCallback(() => call('GET plans/:id', { id, query: { view, ...role ? { role } : {} } }), [call, id, view, role, refresh])
  const graph = useRead(readGraph)
  return <>
    <div className="dt-filters">
      {(['focus', 'all'] as const).map(mode => <Pill key={mode} active={view === mode} onClick={() => setView(mode)}>{t(`dock.${mode}`)}</Pill>)}
    </div>
    <div className="dt-filters">
      <Pill active={!role} onClick={() => setRole(undefined)}>{t('decisionFilter.all')}</Pill>
      {roles.map(end => <Pill key={end} active={role === end} onClick={() => setRole(end)}>{t(`dock.${end}`)}</Pill>)}
    </div>
    <ReadNotice t={t} result={graph} />
    {graph?.data && <PlanGraphView graph={graph.data} t={t} selected={node} select={setNode} />}
    {node && <NodeRead call={call} t={t} id={id} nodeId={node} refresh={refresh} select={setNode} />}
  </>
}

function NodeRead({ call, t, id, nodeId, refresh, select }: DockProps & {
  id: string; nodeId: string; refresh: number; select: (id: string) => void
}) {
  const load = useCallback(() => call('GET plans/:id/nodes/:nodeId', { id, nodeId }), [call, id, nodeId, refresh])
  const result = useRead(load)
  return <>
    <ReadNotice t={t} result={result} />
    {result?.data && <NodeEvidence node={result.data} t={t} select={select} />}
  </>
}

function NodeState({ t, node }: { t: T; node: Pick<PlanNode, 'action' | 'blockedReason'> }) {
  return <><Tag tone={node.action === 'delivered' ? 'success' : node.blockedReason ? 'warning' : 'neutral'}>{t(nodeLabels[node.action])}</Tag>
    {node.blockedReason && node.blockedReason !== node.action && <> {t(nodeLabels[node.blockedReason])}</>}</>
}

const NODE_WIDTH = 176, NODE_HEIGHT = 76, COLUMN_STEP = 216, ROW_STEP = 92
function graphPositions(graph: PlanGraph) {
  const incoming = new Map<string, string[]>(graph.nodes.map(node => [node.id, []]))
  for (const { from, to } of graph.edges) incoming.get(to)?.push(from)
  const ranks = new Map<string, number>(), heights: number[] = []
  function rank(id: string): number {
    const known = ranks.get(id)
    if (known !== undefined) return known
    let level = 0
    for (const parent of incoming.get(id) ?? []) level = Math.max(level, rank(parent) + 1)
    ranks.set(id, level)
    return level
  }
  const positions = new Map<string, { x: number; y: number }>()
  for (const node of graph.nodes) {
    const column = rank(node.id), row = heights[column] ?? 0
    heights[column] = row + 1
    positions.set(node.id, { x: column * COLUMN_STEP, y: row * ROW_STEP })
  }
  return { positions, width: (heights.length - 1) * COLUMN_STEP + NODE_WIDTH, height: (Math.max(1, ...heights) - 1) * ROW_STEP + NODE_HEIGHT }
}

function PlanGraphView({ graph, selected, select, t }: { graph: PlanGraph; selected: string | undefined; select: (id: string) => void; t: T }) {
  const names = new Map(graph.nodes.map(node => [node.id, node.title]))
  const arrow = useId()
  const { positions, width, height } = graphPositions(graph)
  return <>
    <h3 className="dt-section-title">{graph.goal || graph.id} <Tag tone="neutral">{t(planLabels[graph.summary.status])}</Tag></h3>
    <div className="dt-stats">{roles.map(end => <span className="dt-stat" key={end}>
      {t(end === 'backend' ? 'progressBackend' : 'progressFrontend')}
      <span className="dt-stat-value">{graph.stats[end].delivered} / {graph.stats[end].total}</span>
    </span>)}</div>
    {!graph.nodes.length && <Hint>{t('dock.noNodes')}</Hint>}
    {graph.nodes.length > 0 && <div className="dt-chat-graph" tabIndex={0} aria-label={t('dock.planTitle')}>
      <div style={{ position: 'relative', width, height }}>
        <svg className="dt-chat-graph-edges" width={width} height={height} aria-hidden="true">
          <defs><marker id={arrow} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7Z" fill="currentColor" /></marker></defs>
          {graph.edges.map(edge => {
            const from = positions.get(edge.from), to = positions.get(edge.to)
            if (!from || !to) return null
            const start = from.x + NODE_WIDTH, middle = (start + to.x) / 2, y = from.y + NODE_HEIGHT / 2, end = to.y + NODE_HEIGHT / 2
            return <path key={`${edge.from}:${edge.to}`} d={`M${start} ${y} C${middle} ${y} ${middle} ${end} ${to.x} ${end}`}
              fill="none" stroke="currentColor" markerEnd={`url(#${arrow})`} />
          })}
        </svg>
        {graph.nodes.map(node => {
          const position = positions.get(node.id)!
          return <button key={node.id} type="button" className="dt-chat-graph-node" style={{ left: position.x, top: position.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
            title={node.title} aria-pressed={selected === node.id} onClick={() => select(node.id)}>
            <strong>{node.title}</strong><span>{t(`dock.${node.role}`)} · <NodeState t={t} node={node} /></span>
          </button>
        })}
      </div>
    </div>}
    {graph.edges.length > 0 && <details className="dt-section" aria-label={t('dock.edges')}>
      <summary>{t('dock.edges')}</summary>
      <ul className="dt-md">{graph.edges.map(edge => <li key={`${edge.from}:${edge.to}`}>
        {names.get(edge.from) ?? edge.from} → {names.get(edge.to) ?? edge.to}
      </li>)}</ul>
    </details>}
  </>
}

function NodeEvidence({ node, select, t }: { node: PlanNode; select: (id: string) => void; t: T }) {
  const rows: [string, ReactNode][] = [[t('statusTitle'), <NodeState t={t} node={node} />], [t('dock.demonstration'), node.demonstration]]
  if (node.blockedBy.length) rows.push([t('dock.edges'), node.blockedBy.map(id => <Pill key={id} active={false} onClick={() => select(id)}>{id}</Pill>)])
  if (node.superseded?.replacements.length) rows.push([t('dock.replacements'), node.superseded.replacements.map(id =>
    <Pill key={id} active={false} onClick={() => select(id)}>{id}</Pill>)])
  if (node.ticketId) rows.push([t('ticketId'), <code className="dt-mono">{node.ticketId}</code>])
  if (node.execution?.worktree) rows.push([t('executionWorktree'), <code className="dt-mono">{node.execution.worktree}</code>])
  if (node.execution?.branch) rows.push([t('executionBranch'), <code className="dt-mono">{node.execution.branch}</code>])
  if (node.execution?.base) rows.push([t('executionBaseSha'), <code className="dt-mono">{node.execution.base.sha}</code>])
  if (node.delivery) rows.push([t('mainlineCandidate'), <code className="dt-mono">{node.delivery.candidate}</code>],
    [t('mainlineIntegration'), <code className="dt-mono">{node.delivery.integration}</code>],
    [t('mainlineActual'), <code className="dt-mono">{node.delivery.actual}</code>])
  return <Section title={node.title} count={node.id}>
    <KeyValues rows={rows} />
    {node.criteria.length > 0 && <div className="dt-section">
      <h4 className="dt-section-title">{t('dock.criteria')}</h4>
      <ul className="dt-md">{node.criteria.map(criterion => <li key={criterion.id}>
        <strong>{criterion.id}. {criterion.statement}</strong><p>{criterion.observable}</p>
      </li>)}</ul>
    </div>}
  </Section>
}

type Doc = ApiResponse<'GET doc-tree'>
type DocLocation = { path: string; anchor?: string }
type DocTarget = Partial<DocLocation> & { from?: Doc['source']; history: DocLocation[] }
type DocRead = { kind: 'document'; doc: Doc } | { kind: 'mismatch' } | { kind: 'failure'; error: unknown }
const ROOT: DocTarget = { history: [] }

async function readDocument(call: Call, ticketId: string | undefined, path?: string): Promise<DocRead> {
  if (ticketId === '') return { kind: 'mismatch' }
  try {
    const doc = await call('GET doc-tree', { query: { ...path === undefined ? {} : { path }, ...ticketId === undefined ? {} : { ticketId } } })
    const matches = ticketId === undefined ? doc.source.kind === 'mainline' : doc.source.kind === 'ticket' && doc.source.ticketId === ticketId
    return matches && doc.path === (path ?? 'DOCS.md') ? { kind: 'document', doc } : { kind: 'mismatch' }
  } catch (error) { return { kind: 'failure', error } }
}

function sameRevision(a: Doc['source'], b: Doc['source']): boolean {
  return a.commit === b.commit && (a.kind === 'mainline' ? b.kind === 'mainline' && a.ref === b.ref
    : b.kind === 'ticket' && a.ticketId === b.ticketId && a.worktree === b.worktree)
}

const missing = (result: DocRead): boolean => result.kind === 'failure' && result.error instanceof ApiError && result.error.missing

/** Browse one mounted project's mainline or one Ticket's committed Doc Tree. Never substitute sources. */
export function DocTreeDock({ call, t, ticketId }: DockProps & { ticketId?: string }) {
  const [navigation, setNavigation] = useState<{ call: Call; ticketId: string | undefined; target: DocTarget }>()
  const navigate = (target: DocTarget) => setNavigation({ call, ticketId, target })
  const target = navigation?.call === call && navigation.ticketId === ticketId ? navigation.target : ROOT
  const load = useCallback(async (current: () => boolean) => {
    const result = await readDocument(call, ticketId, target.path)
    if (!current() || !target.from || !(result.kind === 'document' ? !sameRevision(target.from, result.doc.source) : missing(result))) {
      return { result, target }
    }
    // A 404 has no revision stamp: the file may be absent in the same version or gone after the ref moved.
    const root = await readDocument(call, ticketId)
    if (missing(result) && root.kind === 'document' && sameRevision(target.from, root.doc.source)) return { result, target }
    return { result: root, target: ROOT, moved: root.kind === 'document' }
  }, [call, ticketId, target])
  const request = useRead(load)
  const page = request?.data
  const doc = page?.result.kind === 'document' ? page.result.doc : undefined
  const article = useRef<HTMLElement>(null)
  const loaded = page?.target
  useEffect(() => {
    if (!doc || !article.current || (!target.path && !page?.moved)) return
    const fragment = loaded?.anchor
    const heading = fragment && [...article.current.querySelectorAll<HTMLElement>('[data-doc-anchor]')]
      .find(element => element.dataset.docAnchor === fragment)
    const focus = heading || article.current
    focus.focus({ preventScroll: true })
    focus.scrollIntoView?.({ block: 'start' })
  }, [doc, loaded, page?.moved, target.path])
  const back = loaded?.history.at(-1)
  const from = doc?.source ?? (page && missing(page.result) ? loaded?.from : undefined)
  const failure = page?.result.kind === 'mismatch' ? t('dock.docScopeMismatch') : page?.result.kind === 'failure'
    ? missing(page.result) ? t('dock.docMissing') : errorText(page.result.error) : undefined
  return <div className="dt-embedded" style={dockStyle}><Section title={t('dock.docTitle')}
    badge={<Tag tone="neutral">{t(ticketId === undefined ? 'dock.docMainline' : 'dock.docCandidate')}</Tag>}
    action={<Button size="sm" onClick={() => navigate({ history: [] })}>{t('dock.docRoot')}</Button>}>
    {loaded && back && from && <div><Button size="sm" variant="outline" onClick={() => navigate({ ...back, from, history: loaded.history.slice(0, -1) })}>
      {t('dock.docBack')}
    </Button></div>}
    <ReadNotice t={t} result={request} />
    {failure !== undefined && <p className="dt-error" role="alert">{failure}</p>}
    {page?.moved && <p className="dt-hint" role="status">{t('dock.docMoved')}</p>}
    {doc && loaded && <>
      <DocSource source={doc.source} t={t} />
      <p className="dt-hint dt-mono">{doc.path}</p>
      <article ref={article} tabIndex={-1} className="dt-md">
        <DocMarkdown doc={doc} open={location => {
          const visit = { path: doc.path, ...loaded.anchor ? { anchor: loaded.anchor } : {} }
          if (location.path !== visit.path || location.anchor !== visit.anchor) {
            navigate({ ...location, from: doc.source, history: [...loaded.history, visit] })
          }
        }} />
      </article>
    </>}
  </Section></div>
}

function DocSource({ t, source }: { t: T; source: Doc['source'] }) {
  const code = (value: string) => <code className="dt-mono">{value}</code>
  const rows: [string, ReactNode][] = [[t('dock.docCommit'), code(source.commit)]]
  if (source.kind === 'mainline') rows.push([t('dock.docRef'), code(source.ref)])
  else rows.push([t('ticketId'), code(source.ticketId)], [t('executionWorktree'), code(source.worktree)],
    [t('mainlineStatus'), t(source.unmerged ? 'dock.docUnmerged' : 'dock.docMerged')])
  return <KeyValues rows={rows} />
}

/** Resolve only an in-repository Markdown path. Never pass repository links to browser navigation. */
function markdownLocation(from: string, href: string): DocLocation | undefined {
  const target = decodeHTML(href)
  const hash = target.indexOf('#')
  const path = (hash === -1 ? target : target.slice(0, hash)).split('?', 1)[0] ?? ''
  let decoded: string, anchor: string | undefined
  try {
    decoded = decodeURIComponent(path)
    anchor = hash === -1 ? undefined : decodeURIComponent(target.slice(hash + 1)) || undefined
  } catch { return undefined }
  if ((!decoded && !anchor) || decoded.startsWith('/') || /[\\:\p{Cc}\p{Cs}]/u.test(decoded) || (anchor && /[\p{Cc}\p{Cs}]/u.test(anchor))) return undefined
  if (!decoded) return anchor ? { path: from, anchor } : undefined
  if (!/\.(?:md|markdown)$/i.test(decoded)) return undefined
  const base = from.split('/').slice(0, -1)
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (!base.length) return undefined; base.pop() }
    else base.push(part)
  }
  const resolved = base.join('/')
  return resolved.length <= 512 ? { path: resolved, ...anchor ? { anchor } : {} } : undefined
}

const markdown = new Marked()
const parser = new Parser()
parser.textRenderer.html = () => ''
const headings = ['h2', 'h3', 'h4', 'h5', 'h6', 'h6'] as const
const docLinkStyle = { background: 'none', border: 0, padding: 0, font: 'inherit', cursor: 'pointer' } as const

function DocMarkdown({ doc, open }: { doc: Doc; open: (location: DocLocation) => void }) {
  const slugs = new GithubSlugger()
  const render = (tokens: Token[] | undefined): ReactNode => tokens?.map((token, index) => <Fragment key={index}>{part(token)}</Fragment>)
  function part(token: Token): ReactNode {
    switch (token.type) {
      case 'heading': {
        if (!token.tokens) return token.raw
        const Heading = headings[token.depth - 1] ?? 'h6'
        const slug = slugs.slug(decodeHTML(parser.parseInline(token.tokens, parser.textRenderer)))
        return <Heading tabIndex={-1} data-doc-anchor={slug} className="dt-md-heading">{render(token.tokens)}</Heading>
      }
      case 'paragraph': return <p>{render(token.tokens)}</p>
      case 'list': {
        const List = token.ordered ? 'ol' : 'ul'
        return <List start={token.start || undefined}>{token.items.map((item: Tokens.ListItem, index: number) => <li key={index}>
          {render(item.tokens)}
        </li>)}</List>
      }
      case 'table': return <div style={{ overflowX: 'auto' }}><table>
        <thead><tr>{token.header.map((cell: Tokens.TableCell, index: number) => <th scope="col" key={index}>{render(cell.tokens)}</th>)}</tr></thead>
        <tbody>{token.rows.map((row: Tokens.TableCell[], index: number) => <tr key={index}>
          {row.map((cell, column) => <td key={column}>{render(cell.tokens)}</td>)}
        </tr>)}</tbody>
      </table></div>
      case 'link': {
        const location = markdownLocation(doc.path, token.href)
        return location ? <button type="button" className="dt-inline-link" style={docLinkStyle} onClick={() => open(location)}>
          {render(token.tokens)}
        </button> : render(token.tokens)
      }
      case 'blockquote': return <blockquote>{render(token.tokens)}</blockquote>
      case 'strong': return <strong>{render(token.tokens)}</strong>
      case 'em': return <em>{render(token.tokens)}</em>
      case 'del': return <del>{render(token.tokens)}</del>
      case 'code': return <pre className="dt-mono" style={{ whiteSpace: 'pre-wrap' }}><code>{token.text}</code></pre>
      case 'codespan': return <code className="dt-code">{token.text}</code>
      case 'br': return <br />
      case 'hr': return <hr />
      case 'checkbox': return token.checked ? '☑ ' : '☐ '
      case 'image': case 'escape': return decodeHTML(token.text)
      case 'text': return token.tokens ? render(token.tokens) : decodeHTML(token.text)
      default: return null
    }
  }
  return render(markdown.lexer(doc.markdown))
}
