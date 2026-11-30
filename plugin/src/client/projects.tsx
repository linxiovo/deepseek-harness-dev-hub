/** The hub's project rail and the form that registers a local checkout with its GitHub repository. */
import { useEffect, useState, type FormEvent } from 'react'
import { usePoll, type CreateProjectResult, type ProjectView } from './api.ts'
import { Button, Dot, Icon, Input, Modal } from './controls.tsx'
import { hubError, useHub } from './hub.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { Field } from './settings-kit.tsx'
import { Hint } from './widgets.tsx'

/** What one project row can show without reading another project's store: the mounted project answers, the rest stay silent. */
function ProjectFacts({ enabled }: { enabled: boolean }) {
  const { t, call } = usePanel()
  const attention = usePoll(() => enabled ? call('GET attention/summary') : Promise.resolve(undefined), [call, enabled])
  const sources = usePoll(() => enabled ? call('GET sources') : Promise.resolve(undefined), [call, enabled], 10_000)
  const listening = sources.data?.some(source => source.enabled && source.state === 'ready')
  const fact = (label: string, value: string | number | undefined) => <span className="dt-hub-fact">{label} {value ?? t('empty')}</span>
  return <span className="dt-hub-facts">
    {fact(t('projectAwaiting'), attention.data?.awaitingHuman)}
    {fact(t('projectRunning'), attention.data?.running)}
    <span className="dt-hub-fact"><Dot state={listening === undefined ? 'idle' : listening ? 'done' : 'warning'} />
      {listening === undefined ? t('empty') : t(listening ? 'projectWatching' : 'projectNotWatching')}</span>
  </span>
}

/** Register one local checkout as a project; the host verifies the repository, the workspace and the base ref before accepting it. */
export function CreateProjectForm({ disabled = false, submitLabel, onCreated }: {
  disabled?: boolean; submitLabel?: string; onCreated?: (result: CreateProjectResult) => void
}) {
  const { t, install, notify, restart } = usePanel()
  const { reload } = useHub()
  const [repository, setRepository] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [baseRef, setBaseRef] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const ready = !!repository.trim() && !!workspace.trim() && !!baseRef.trim()
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ready || busy || disabled) return
    setBusy(true)
    setMessage(undefined)
    try {
      const result = await install('POST projects', { body: { repository: repository.trim(), workspace: workspace.trim(),
        baseRef: baseRef.trim() } })
      if (result.reused) setMessage(t('projectReused'))
      else notify(t('projectCreated', { repository: result.project.repository }))
      if (result.restarting) restart()
      await reload()
      onCreated?.(result)
    } catch (failure) {
      // A refusal is the operator's to fix: keep it next to the fields instead of only in a toast.
      setMessage(hubError(t, failure))
    } finally { setBusy(false) }
  }
  return <form className="dt-form" onSubmit={event => { void submit(event) }}>
    <Field label={t('projectRepository')}>
      <Input value={repository} spellCheck={false} autoComplete="off" placeholder="owner/name"
        onChange={event => setRepository(event.target.value)} />
    </Field>
    <Field label={t('projectWorkspace')}>
      <Input value={workspace} spellCheck={false} autoComplete="off" placeholder={t('projectWorkspace')}
        onChange={event => setWorkspace(event.target.value)} />
    </Field>
    <Field label={t('projectBaseRef')}>
      <Input value={baseRef} spellCheck={false} autoComplete="off" placeholder="main"
        onChange={event => setBaseRef(event.target.value)} />
    </Field>
    <Hint>{t('projectWorkspaceHint')}</Hint>
    {message && <p className="dt-error" role="alert">{message}</p>}
    <div className="dt-form-actions">
      <Button type="submit" variant="primary" disabled={!ready || busy || disabled}>{submitLabel ?? t('projectCreate')}</Button>
    </div>
  </form>
}

function NewProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = usePanel()
  return <Modal open={open} onClose={onClose} title={t('projectNew')} closeLabel={t('close')} description={t('projectWorkspaceHint')}>
    <CreateProjectForm onCreated={() => onClose()} />
  </Modal>
}

/**
 * Historical projects, one row each, with progress for the mounted project only.
 * Another project's Tickets and Sources are not read: the host does not poll them, so a zero there would be a guess.
 */
export function ProjectRail() {
  const { t, install, notify, restart } = usePanel()
  const { data, reload } = useHub()
  const projects = data?.projects.projects ?? []
  const runtime = data?.runtime
  const onboarding = data?.onboarding
  const activeId = runtime?.projectId ?? data?.projects.activeProjectId ?? null
  const switching = runtime?.reason === 'switching'
  const [pending, setPending] = useState<string>()
  const [selecting, setSelecting] = useState(false)
  const [open, setOpen] = useState(false)
  // A switch is complete when the runtime mounts the target, not when the selection request returns.
  useEffect(() => {
    if (pending && runtime?.projectId === pending && !switching) setPending(undefined)
  }, [pending, runtime, switching])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => { setPending(undefined); notify(t('projectSwitchTimeout')) }, 30_000)
    return () => clearTimeout(timer)
  }, [pending, notify, t])
  const select = async (project: ProjectView) => {
    if (selecting || pending !== undefined || switching || project.id === activeId) return
    setSelecting(true)
    setPending(project.id)
    try {
      const result = await install('POST projects/:projectId/select', { projectId: project.id })
      if (result.restarting) restart()
      else { setPending(undefined); await reload() }
    } catch (failure) { setPending(undefined); notify(hubError(t, failure)) }
    finally { setSelecting(false) }
  }
  const blocked = onboarding !== undefined && onboarding.status !== 'ready'
  const reason = onboarding?.status === 'models-required' ? t('newProjectBlockedModels') : t('newProjectBlockedGithub')
  const disabled = blocked || switching || pending !== undefined
  return <aside className="dt-hub-rail" aria-label={t('projectsLabel')}>
    <div className="dt-hub-rail-head">
      <span className="dt-hub-rail-title">{t('projectsLabel')}</span>
      <Button size="sm" variant="outline" icon={<Icon name="plus" size={14} />} disabled={disabled}
        title={blocked ? reason : undefined} onClick={() => setOpen(true)}>{t('projectNew')}</Button>
    </div>
    <ul className="dt-hub-projects">
      {projects.map(project => <li key={project.id}>
        <button type="button" className="dt-hub-project" aria-current={project.id === activeId ? 'true' : undefined}
          disabled={switching || pending !== undefined || selecting} onClick={() => { void select(project) }}>
          <span className="dt-hub-project-name">{project.repository}</span>
          <span className="dt-hub-project-path" title={project.workspace}>{project.workspace}</span>
          {project.id === activeId ? <ProjectFacts enabled={runtime?.status !== undefined} />
            : <span className="dt-hub-facts"><span className="dt-hub-fact">{t('projectInactive')}</span></span>}
        </button>
      </li>)}
    </ul>
    {(switching || pending !== undefined) && <p className="dt-hint" role="status">
      {pending && projects.find(project => project.id === pending)?.repository
        ? t('projectSwitchingTo', { repository: projects.find(project => project.id === pending)!.repository })
        : t('projectSwitching')}
    </p>}
    {runtime?.status === 'paused' && runtime.reason ? <p className="dt-hint">
      {t(`runtimeReason.${runtime.reason}` as DshSuperagentKey)}</p> : null}
    <NewProjectDialog open={open} onClose={() => setOpen(false)} />
  </aside>
}
