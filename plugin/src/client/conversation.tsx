/** Contributions to native Conversation, Workspace rows, and right-sidebar tabs. */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ActionCardBodyProps, ActionCardRegistry } from '@deepseek-ai/dsh-client-ui-action-cards/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ApiResponse } from '../app/api.ts'
import { HANDOFF_CARD } from '../handoff-brief.ts'
import { apiMessages, caller } from './api.ts'
import STYLES from './client.css?raw'
import { AttentionCards, HandoffCard } from './conversation-cards.tsx'
import { DocTreeDock, PlanDock } from './conversation-dock.tsx'
import { Button, StateDot, type DotState } from './controls.tsx'
import type { T } from './text.ts'

type Project = ApiResponse<'GET project/conversation'>
type Worker = Project['workers'][number]
type PlanTarget = { projectId: string; planId?: string; nodeId?: string }
type DocTarget = { projectId: string; ticketId?: string; path?: string }
type ProjectSnapshot = { project: Project; workers: ReadonlyMap<string, Worker> }
type TabParams = SidebarRightTabInfo['tab']['navigation']['params']
const PLAN = 'superagent-plan', DOC = 'superagent-doc-tree', ENTRY = 'dsh-superagent'
const REFRESH_MS = 5_000

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    [PLAN]: PlanTarget
    [DOC]: DocTarget
  }
}

function projectSource(t: T) {
  const listeners = new Set<() => void>()
  let value: ProjectSnapshot | undefined, controller: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined
  const messages = () => apiMessages(t)
  const publish = (project: Project | undefined) => {
    if (JSON.stringify(value?.project) === JSON.stringify(project)) return
    value = project && { project, workers: new Map(project.workers.map(worker => [worker.sessionId, worker])) }
    for (const listener of listeners) listener()
  }
  const stop = () => { controller?.abort(); clearTimeout(timer) }
  const refresh = async () => {
    stop()
    const { signal } = controller = new AbortController()
    try {
      const mount = await caller(messages, undefined, signal)('GET runtime')
      if (signal.aborted) return
      if (!mount.projectId || mount.reason === 'switching' || value?.project.projectId !== mount.projectId) publish(undefined)
      if (mount.projectId && mount.reason !== 'switching') {
        const project = await caller(messages, mount.projectId, signal)('GET project/conversation')
        if (signal.aborted) return
        publish(project.projectId === mount.projectId ? project : undefined)
        return value
      }
    } catch {
      if (!signal.aborted) publish(undefined)
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void refresh(), document.hidden ? REFRESH_MS * 6 : REFRESH_MS)
    }
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) void refresh()
      return () => { listeners.delete(listener); if (!listeners.size) { stop(); value = undefined } }
    },
    snapshot: () => value,
    refresh: async () => { if (listeners.size) await refresh() },
    refreshSnapshot: () => listeners.size ? refresh() : Promise.resolve(undefined),
    stop,
  }
}

const noSubscribe = () => () => {}
const emptySnapshot = () => undefined
const workerDots: Record<Worker['state'], DotState> = { running: 'ongoing', attention: 'warning', paused: 'warning', idle: 'idle', ended: 'done' }
const stageText = (project: Project, t: T) => project.stage === 'execution' || project.awaitingHuman > 0 && project.stage === 'waiting'
  ? t('chat.progress', { running: project.running, awaiting: project.awaitingHuman }) : t(`chat.stage.${project.stage}`)

function scopedParams(params: TabParams): params is PlanTarget & DocTarget {
  return !!params && typeof params === 'object' && 'projectId' in params && typeof params.projectId === 'string'
}

export function registerConversation(ctx: Context, t: T, ns: 'dshSuperagent'): void {
  const source = projectSource(t)
  const mounted = ctx.sidebarRight.mounted
  const subscribeMounted = (listener: () => void) => mounted.subscribe(listener)
  const mountedId = () => mounted.getSnapshot()
  const href = (project: Project, planId?: string | null, nodeId?: string): PlanTarget => ({ projectId: project.projectId,
    ...(planId && { planId }), ...(nodeId && { nodeId }) })
  const isRelated = (project: ProjectSnapshot, id: string) => project.project.hubSessionId === id || project.workers.has(id)
  function useProject(eligible: boolean) {
    return useSyncExternalStore(eligible ? source.subscribe : noSubscribe, eligible ? source.snapshot : emptySnapshot)
  }
  function useRelated({ sessionId, useSessionAccess }: Pick<PropsRuntime<'sidebar.session.row.hover'>, 'sessionId' | 'useSessionAccess'>) {
    const operator = useSessionAccess(sessionId, 'session/rename')
    const snapshot = useProject(operator)
    return snapshot && isRelated(snapshot, sessionId) ? snapshot : undefined
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = STYLES
    document.head.append(style)
    return () => { navigation?.cancel(); source.stop(); style.remove() }
  }, 'dsh-superagent: native conversation styles')

  async function openDock(id: SessionId, kind: typeof PLAN | typeof DOC, target: PlanTarget | DocTarget) {
    // A mounted project can change before the next status poll. Check authority before acting on a cached row.
    const current = await source.refreshSnapshot()
    if (mounted.getSnapshot() === id && current?.project.projectId === target.projectId && isRelated(current, id)) {
      ctx.sidebarRight.openContent(kind, target, { key: kind })
    }
  }
  let navigation: { id: SessionId; target: PlanTarget; cancel: () => void } | undefined
  function openFromWorkspace(id: SessionId, target: PlanTarget) {
    navigation?.cancel()
    const original = mounted.getSnapshot()
    if (original === id) { void openDock(id, PLAN, target); return }
    let leftOriginal = false
    const unsubscribe = mounted.subscribe(onSelection)
    const timer = setTimeout(() => cancel(), REFRESH_MS)
    function cancel() { unsubscribe(); clearTimeout(timer); if (navigation?.cancel === cancel) navigation = undefined }
    function onSelection() {
      const selected = mounted.getSnapshot()
      if (selected && selected !== id && (selected !== original || leftOriginal)) cancel()
      else if (!selected || selected === id) leftOriginal = true
    }
    navigation = { id, target, cancel }
    ctx.uiWorkspace.openSession(id)
  }

  function Toolbar(props: PropsRuntime<'conversation.header.leading'>) {
    const sessionId = useSyncExternalStore(subscribeMounted, mountedId)
    useEffect(() => {
      if (!navigation || sessionId !== navigation.id || mounted.getSnapshot() !== sessionId) return
      const { target, cancel } = navigation
      cancel()
      // mounted changes before React commits the destination Session's rightbar surface.
      void openDock(sessionId, PLAN, target)
    }, [sessionId])
    return sessionId ? <ProjectToolbar sessionId={sessionId} useSessionAccess={props.useSessionAccess} /> : null
  }
  function ProjectToolbar(props: Pick<PropsRuntime<'sidebar.session.row.hover'>, 'sessionId' | 'useSessionAccess'>) {
    const snapshot = useRelated(props)
    const project = snapshot?.project
    if (!project || project.hubSessionId !== props.sessionId) return null
    return <div className="dt-chat-status">
      <strong title={project.repository}>{project.repository}</strong><span>{stageText(project, t)}</span>
      <Button size="sm" variant="outline" onClick={() => void openDock(props.sessionId, PLAN, href(project, project.planId))}>{t('chat.openDag')}</Button>
      <Button size="sm" onClick={() => void openDock(props.sessionId, DOC, { projectId: project.projectId })}>{t('dock.docTitle')}</Button>
    </div>
  }
  function DotRow(props: PropsRuntime<'sidebar.session.row.leading'> & { trailing?: boolean }) {
    const snapshot = useRelated(props)
    if (!snapshot) return null
    const { project, workers } = snapshot, worker = workers.get(props.sessionId)
    const state = worker ? workerDots[worker.state] : project.awaitingHuman || project.stage === 'clarification' || project.stage === 'paused'
      ? 'warning' : project.running || project.stage === 'planning' || project.stage === 'splitting' ? 'ongoing' : 'idle'
    const label = worker ? t(`chat.worker.${worker.state}`) : stageText(project, t)
    return <span className="dt-chat-dot" role="img" aria-label={label} title={label}
      data-trailing={props.trailing || undefined}><StateDot state={state} /></span>
  }
  function HoverRow(props: PropsRuntime<'sidebar.session.row.hover'>) {
    const snapshot = useRelated(props)
    if (!snapshot) return null
    const { project, workers } = snapshot, worker = workers.get(props.sessionId)
    return <div className="dt-chat-hover" onClick={event => event.stopPropagation()}>
      <strong>{project.repository}</strong>
      {worker && <span>{worker.title} · {t(`chat.worker.${worker.state}`)}</span>}
      <span>{stageText(project, t)}</span>
      <Button size="sm" variant="outline" onClick={() => openFromWorkspace(props.sessionId, href(project, worker?.planId ?? project.planId, worker?.nodeId))}>{t('chat.openDag')}</Button>
    </div>
  }
  function TurnCards(props: PropsRuntime<'conversation.chat.turnTail'>) {
    const turn = props.useChat((snapshot: ChatSnapshot) => snapshot.timeline.turnOrder.findLast(id => snapshot.timeline.turns.get(id)?.status === 'closed'))
    const eligible = props.useSessionAccess(props.sessionId, 'session/rename')
    const snapshot = useProject(eligible && turn === props.turn.turn)
    const project = snapshot?.project
    if (!project || project.hubSessionId !== props.sessionId) return null
    return <AttentionCards project={project} refresh={source.refresh} t={t} />
  }
  function Dock({ sessionId, useTabInfo, useSessionAccess }: PropsRuntime<'sidebar.right.pane.tab'>) {
    const { tab } = useTabInfo(), { navigation } = tab
    const params = navigation.params
    const snapshot = useRelated({ sessionId, useSessionAccess })
    const projectId = scopedParams(params) ? params.projectId : undefined
    const call = useMemo(() => caller(() => apiMessages(t), projectId), [projectId])
    if (!snapshot || !scopedParams(params) || snapshot.project.projectId !== params.projectId) return <p className="dt-hint">{t('chat.scopeUnavailable')}</p>
    const worker = snapshot.workers.get(sessionId)
    return <div className="dt-chat-dock" key={`${params.projectId}:${navigation.revision}`}>
      <div className="dt-actions">
        {tab.kind === PLAN
          ? <Button size="sm" onClick={() => void openDock(sessionId, DOC,
            { projectId: params.projectId, ...(worker && { ticketId: worker.ticketId }) })}>{t('dock.docTitle')}</Button>
          : <Button size="sm" onClick={() => void openDock(sessionId, PLAN, href(snapshot.project, worker?.planId ?? snapshot.project.planId, worker?.nodeId))}>{t('chat.openDag')}</Button>}
      </div>
      {/* A document opens in the Doc Tree tab: dependencies and documents stay separate entrances. */}
      {tab.kind === PLAN ? <PlanDock t={t} call={call} {...params}
        onOpenDoc={target => void openDock(sessionId, DOC, { projectId: params.projectId, ...target })} />
        : <DocTreeDock t={t} call={call} {...params} />}
    </div>
  }
  function Handoff({ sessionId, ...props }: ActionCardBodyProps<'dshSuperagent'>) {
    const snapshot = useProject(true)
    if (!snapshot || snapshot.project.hubSessionId !== sessionId) return null
    return <HandoffCard {...props} project={snapshot.project} refresh={source.refresh} />
  }

  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({ name: 'conversation.header.leading', priority: 100 }, Toolbar))
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({ name: 'conversation.chat.turnTail', id: ENTRY, order: 50 }, TurnCards))
  ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({ name: 'sidebar.session.row.leading', id: ENTRY, order: 50 }, DotRow))
  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({ name: 'sidebar.session.row.trailing', id: ENTRY, order: 50 }, props => <DotRow {...props} trailing />))
  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({ name: 'sidebar.session.row.hover', id: ENTRY, order: 50 }, HoverRow))
  for (const kind of [PLAN, DOC]) {
    ctx.effect(() => ctx.sidebarRightTabs.register({ id: kind, kind, title: () => t(kind === PLAN ? 'dock.planTitle' : 'dock.docTitle') }), `dsh-superagent: ${kind} tab`)
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: kind }, Dock))
  }
  // The Host and browser declare different registries under the same service name.
  const cards = ctx.actionCards as unknown as ActionCardRegistry
  ctx.effect(() => cards.register({ action: HANDOFF_CARD, locale: ns, Body: Handoff }), 'dsh-superagent: native Handoff card')
}
