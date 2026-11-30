/** The first-run guide: connect GitHub, assign the backend and frontend models, confirm the presets, then create a project. */
import { useState, type FormEvent } from 'react'
import type { RoleModel } from '../policy.ts'
import type { SetupProblem } from '../setup.ts'
import { usePoll, type OnboardingView } from './api.ts'
import { Button, Input } from './controls.tsx'
import { hubError, useHub, type HubSnapshot } from './hub.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { CreateProjectForm } from './projects.tsx'
import { Field, ModelField, SettingsProvider, useSettings } from './settings-kit.tsx'
import type { T } from './text.ts'
import { Hint, KeyValues, Section, SetupMessage } from './widgets.tsx'

const missingNames = (t: T, missing: readonly ('backend' | 'frontend')[]): string =>
  missing.map(role => t(role === 'backend' ? 'modelBackend' : 'modelFrontend')).join(t('listSeparator'))

/** A banner for a mounted project while the installation is not ready: the panel stays readable, writing does not. */
export function HubNotice({ view }: { view: OnboardingView }) {
  const { t } = usePanel()
  const text = view.status === 'models-required' ? t('hubNoticeModels', { roles: missingNames(t, view.missing) })
    : view.status === 'blocked' ? t('hubNoticeBlocked') : t('hubNoticeGithub')
  return <p className="dt-hub-notice" role="status">{text}</p>
}

/** Step 1: verify an already signed-in GitHub CLI on the host; a refusal is an answer, not an exception. */
function GithubStep({ view }: { view: OnboardingView }) {
  const { t, install, notify } = usePanel()
  const { reload } = useHub()
  const [cli, setCli] = useState('')
  const [problem, setProblem] = useState<SetupProblem | undefined>(view.status === 'blocked' ? view.problem : undefined)
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const command = cli.trim()
    if (!command || busy) return
    setBusy(true)
    setMessage(undefined)
    setProblem(undefined)
    try {
      const result = await install('POST onboarding/github/verify', { body: { cli: command } })
      if (result.status === 'blocked') {
        setProblem(result.problem)
        setMessage(t('githubBlocked'))
        return
      }
      // A verification that leaves the installation unconfigured is not a connection: stay on this step.
      if (result.status === 'unconfigured') { setMessage(t('githubBlocked')); return }
      notify(t('githubVerified', { login: result.identity.login }))
      await reload()
    } catch (failure) {
      setMessage(hubError(t, failure))
    } finally { setBusy(false) }
  }
  return <div className="dt-onboarding-body">
    <Hint>{t('githubIntro')}</Hint>
    <form className="dt-form" onSubmit={event => { void submit(event) }}>
      <Field label={t('githubCliLabel')}>
        <Input value={cli} spellCheck={false} autoComplete="off" placeholder={t('githubCliPlaceholder')}
          onChange={event => setCli(event.target.value)} />
      </Field>
      {problem && <p className="dt-error" role="alert"><SetupMessage problem={problem} /></p>}
      {message && <p className="dt-error" role="alert">{message}</p>}
      <div className="dt-form-actions">
        <Button type="submit" variant="primary" disabled={busy || !cli.trim()}>{t('githubVerify')}</Button>
      </div>
    </form>
  </div>
}

/** Step 2: save the whole Executor block, so fields the guide does not edit keep their saved values. */
function ModelsForm({ missing }: { missing: readonly ('backend' | 'frontend')[] }) {
  const { t, call, notify, restart } = usePanel()
  const { reload } = useHub()
  const { settings, reload: reloadSettings } = useSettings()
  const executor = settings.blocks.executor
  const [backend, setBackend] = useState<RoleModel | null>(executor.value.backendModel ?? null)
  const [frontend, setFrontend] = useState<RoleModel | null>(executor.value.frontendModel ?? null)
  const [lightweight, setLightweight] = useState<RoleModel | null>(executor.value.lightweightModel ?? null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const save = async () => {
    if (busy || !backend || !frontend) return
    setBusy(true)
    setMessage(undefined)
    try {
      const result = await call('PUT settings/:block', { block: 'executor', body: { value: { ...executor.value,
        backendModel: backend, frontendModel: frontend, lightweightModel: lightweight }, revision: executor.revision } })
      notify(t(result.restarting ? 'savedRestarting' : 'saved'))
      if (result.restarting) restart()
      await Promise.all([reloadSettings(), reload()])
    } catch (failure) {
      setMessage(hubError(t, failure))
    } finally { setBusy(false) }
  }
  return <div className="dt-onboarding-body">
    <Hint>{t('modelsIntro')}</Hint>
    {missing.length > 0 && <p className="dt-error" role="status">{t('modelsMissing', { roles: missingNames(t, missing) })}</p>}
    <div className="dt-onboarding-models">
      <ModelField id="onboarding-backend" label={t('modelBackend')} value={backend} onChange={setBackend} required />
      <ModelField id="onboarding-frontend" label={t('modelFrontend')} value={frontend} onChange={setFrontend} required />
      <ModelField id="onboarding-lightweight" label={t('modelLightweight')} value={lightweight} onChange={setLightweight} />
    </div>
    {message && <p className="dt-error" role="alert">{message}</p>}
    <div className="dt-form-actions">
      <Button variant="primary" disabled={busy || !backend || !frontend} onClick={() => { void save() }}>{t('saveModels')}</Button>
    </div>
  </div>
}

/** Step 3: state the effective presets and the runtime window, then register the first project in the same step. */
function PresetBody() {
  const { t, install } = usePanel()
  const { settings } = useSettings()
  const mode = usePoll(() => install('GET runtime/mode'), [install], 30_000)
  const [confirmed, setConfirmed] = useState(false)
  const limits = settings.runLimitConfiguration
  const token = (value: number | null) => value === null ? t('noCap') : String(value)
  const effective = limits.effective
  const overridden = effective.maxWorkers !== limits.defaults.maxWorkers || effective.projectTokens !== limits.defaults.projectTokens
    || effective.ticketTokens !== limits.defaults.ticketTokens
    || effective.stagnation.maxAttemptsWithoutProgress !== limits.defaults.stagnation.maxAttemptsWithoutProgress
    || effective.stagnation.idleSeconds !== limits.defaults.stagnation.idleSeconds
  const current = mode.data?.mode
  const notice = current === 'desktop' ? t('runtimeDesktopNotice') : current === 'headless'
    ? t('runtimeHeadlessNotice') : t('runtimeModeUnknown')
  return <>
    <Section title={t('presetTitle')}>
      {/* `null` is an uncapped pool, not a budget of zero. */}
      <KeyValues rows={[
        [t('presetWorkers'), effective.maxWorkers],
        [t('presetProjectTokens'), token(effective.projectTokens)],
        [t('presetTicketTokens'), token(effective.ticketTokens)],
        [t('presetStagnation'), t('presetStagnationValue', { attempts: effective.stagnation.maxAttemptsWithoutProgress,
          seconds: effective.stagnation.idleSeconds })],
      ]} />
      {overridden && <Hint>{t('presetDefaultHint', { workers: limits.defaults.maxWorkers, project: token(limits.defaults.projectTokens),
        ticket: token(limits.defaults.ticketTokens) })}</Hint>}
    </Section>
    <Section title={t('runtimeModeTitle')}>
      <p>{t('runtimeModeCurrent', { mode: current ? t(`runtimeMode.${current}` as DshSuperagentKey) : t('empty') })}</p>
      <Hint>{notice}</Hint>
      {mode.error && <Hint>{t('runtimeModeUnknown')}</Hint>}
    </Section>
    <Section title={t('firstProjectTitle')}>
      <label className="dt-check">
        <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
        <span>{t('confirmPresets')}</span>
      </label>
      <CreateProjectForm disabled={!confirmed} submitLabel={t('firstProjectCreate')} />
    </Section>
  </>
}

/** The guide replaces the panel only while no project is registered; the first project ends it. */
export function Onboarding({ snapshot }: { snapshot: HubSnapshot }) {
  const { t } = usePanel()
  const view = snapshot.onboarding
  const step = view.status === 'ready' ? 3 : view.status === 'models-required' ? 2 : 1
  const steps = [t('onboardingStepGithub'), t('onboardingStepModels'), t('onboardingStepPreset')]
  return <div className="dt-page dt-onboarding">
    <div className="dt-onboarding-card">
      <div>
        <h1 className="dt-onboarding-title">{t('onboardingTitle')}</h1>
        <Hint>{t('onboardingIntro')}</Hint>
      </div>
      <ol className="dt-onboarding-steps">
        {steps.map((label, index) => <li key={label} className="dt-onboarding-step"
          data-state={index + 1 < step ? 'done' : index + 1 === step ? 'current' : 'waiting'}>
          <span className="dt-onboarding-step-index">{index + 1}</span>{label}
        </li>)}
      </ol>
      {step === 1 && <GithubStep view={view} />}
      {view.status === 'models-required' && <SettingsProvider withModels><ModelsForm missing={view.missing} /></SettingsProvider>}
      {step === 3 && <SettingsProvider><PresetBody /></SettingsProvider>}
    </div>
  </div>
}
