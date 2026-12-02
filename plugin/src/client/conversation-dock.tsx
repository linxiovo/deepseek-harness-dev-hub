/** Read-only Plan and committed Doc Tree previews for the native conversation dock. */
import { decodeHTML } from 'entities'
import GithubSlugger from 'github-slugger'
import { Marked, Parser, type Token, type Tokens } from 'marked'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { ApiError, usePoll, type Call } from './api.ts'
import { Button, Icon, Tag } from './controls.tsx'
import { EdgeList, FilterGroup, PlanCanvas, PlanStatusBadge, roleOptions, RoleMeter, usePlanReads, viewOptions } from './plan-graph.tsx'
import { PLAN_ROLES, planActionText, planTone, type PlanRole, type PlanViewMode } from './plan-model.ts'
import { PlanNodeSheet, type PlanDocTarget } from './plan-node.tsx'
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

/** A Plan's filtered DAG and node evidence in the conversation dock. An unpinned dock can pick any registered Plan. */
export function PlanDock({ call, t, planId, nodeId, onOpenDoc }: DockProps & {
  planId?: string; nodeId?: string; onOpenDoc?: ((target: PlanDocTarget) => void) | undefined
}) {
  const [selection, setSelection] = useState<string>()
  const catalog = usePoll(() => planId === undefined ? call('GET plans', { query: { limit: 100 } }) : Promise.resolve(undefined),
    [call, planId], 15_000)
  const items = catalog.data?.items ?? []
  const id = planId ?? (selection && items.some(item => item.id === selection) ? selection : items[0]?.id)
  return <div className="dt-embedded dt-plan-dock" style={dockStyle}>
    {planId === undefined && <>
      {catalog.error && <p className="dt-error" role="alert">{catalog.error.message}</p>}
      {!catalog.data && !catalog.error && <p className="dt-hint" role="status">{t('loading')}</p>}
      {items.length > 1 && <label className="dt-field">{t('dock.planSelect')}
        <select className="dt-select" value={id} onChange={event => setSelection(event.currentTarget.value)}>
          {items.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
        </select>
      </label>}
      {catalog.data && catalog.data.total > items.length && <Hint>{t('plan.catalogPartial', { shown: items.length, total: catalog.data.total })}</Hint>}
      {catalog.data && !items.length && <Hint>{t('plan.noneHint')}</Hint>}
    </>}
    {id && <PlanDockView key={id} call={call} t={t} id={id} onOpenDoc={onOpenDoc} {...nodeId !== undefined && { nodeId }} />}
  </div>
}

function PlanDockView({ call, t, id, nodeId, onOpenDoc }: DockProps & {
  id: string; nodeId?: string | undefined; onOpenDoc?: ((target: PlanDocTarget) => void) | undefined
}) {
  const [view, setView] = useState<PlanViewMode>('focus')
  const [role, setRole] = useState<PlanRole>()
  const [node, setNode] = useState(nodeId)
  const { graph, directory, error, reload } = usePlanReads(call, id, view, role)
  const needs = [...directory.values()].filter(item => planTone(item) === 'attention')
  return <>
    <header className="dt-plan-dock-head">
      <span className="dt-plan-eyebrow"><span className="dt-plan-beacon" aria-hidden />{t('dock.planTitle')}</span>
      <Button size="sm" variant="ghost" icon={<Icon name="refresh" size={13} />} aria-label={t('refreshLabel')} title={t('refreshLabel')}
        onClick={() => { void reload() }} />
    </header>
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    {!graph && !error && <p className="dt-hint" role="status">{t('loading')}</p>}
    {graph && <>
      <div className="dt-plan-dock-title">
        <strong>{graph.goal || graph.id}</strong>
        <PlanStatusBadge t={t} status={graph.summary.status} />
      </div>
      <p className="dt-plan-dock-summary">{t('chat.progress', { running: graph.summary.running, awaiting: graph.summary.awaitingHuman })}</p>
      <div className="dt-plan-dock-meters">
        {PLAN_ROLES.map(end => <RoleMeter key={end} t={t} role={end} {...graph.stats[end]} />)}
      </div>
      {needs.length > 0 && <ul className="dt-plan-needs-list" aria-label={t('plan.needsYou')}>{needs.map(item => <li key={item.id}>
        <button type="button" className="dt-plan-need" onClick={() => setNode(item.id)}>
          <span className="dt-plan-need-title">{item.title}</span>
          <span className="dt-plan-need-action">{planActionText(t, item, directory)}</span>
        </button>
      </li>)}</ul>}
      <div className="dt-plan-dock-filters">
        <FilterGroup size="sm" label={t('plan.viewFilter')} value={view} options={viewOptions(t)} onChange={setView} />
        <FilterGroup size="sm" label={t('plan.roleFilter')} value={role ?? 'all'} options={roleOptions(t, graph.stats)}
          onChange={next => setRole(next === 'all' ? undefined : next)} />
      </div>
      <PlanCanvas compact graph={graph} directory={directory} t={t} selected={node} onSelect={setNode} label={t('dock.planTitle')}
        empty={<p className="dt-hint">{t(view === 'focus' && !role ? 'plan.emptyFocus' : 'dock.noNodes')}</p>} />
      <EdgeList t={t} graph={graph} directory={directory} />
      {node && <PlanNodeSheet variant="inline" call={call} t={t} planId={id} nodeId={node} directory={directory} onSelect={setNode}
        onClose={() => setNode(undefined)} onOpenDoc={onOpenDoc} onChanged={() => { void reload() }} />}
    </>}
  </>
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
export function DocTreeDock({ call, t, ticketId, path }: DockProps & { ticketId?: string; path?: string }) {
  const seeded = useMemo<DocTarget>(() => ({ ...(path ? { path } : {}), history: [] }), [path])
  const [navigation, setNavigation] = useState<{ call: Call; ticketId: string | undefined; seed?: string; target: DocTarget }>()
  const navigate = (target: DocTarget) => setNavigation({ call, ticketId, seed: path, target })
  const target = navigation?.call === call && navigation.ticketId === ticketId && navigation.seed === path ? navigation.target : seeded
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
