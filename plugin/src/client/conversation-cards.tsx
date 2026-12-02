/** Native Handoff body and scoped, secret-free attention actions in the latest completed turn. */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ActionCardBodyProps } from '@deepseek-ai/dsh-client-ui-action-cards/client'
import type { ApiResponse } from '../app/api.ts'
import { HandoffBriefSchema, isDirectHandoffAuthorization } from '../handoff-brief.ts'
import { apiMessages, caller, type Call } from './api.ts'
import { Button } from './controls.tsx'
import type { T } from './text.ts'
import { ExternalLink, Hint, KeyValues } from './widgets.tsx'

type Project = ApiResponse<'GET project/conversation'>
type Quota = Project['quotas'][number]
type Credential = Project['credentials'][number]
type Proposal = ApiResponse<'POST settings-confirmations'>
type HandoffProps = Pick<ActionCardBodyProps<'dshSuperagent'>, 'proposal' | 'decision' | 'act' | 'fallback'>

function useRequest(t: T) {
  const running = useRef(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  return { busy, error, run: async (operation: () => Promise<void>) => {
    if (running.current) return
    running.current = true; setBusy(true); setError('')
    try { await operation() }
    catch (failure) { setError(failure instanceof Error ? failure.message : t('chat.actionUnconfirmed')) }
    finally { running.current = false; setBusy(false) }
  } }
}

export function HandoffCard({ proposal, decision, act, fallback, project, refresh, t }: HandoffProps & {
  project: Project; refresh: () => Promise<void>; t: T
}) {
  const parsed = useMemo(() => HandoffBriefSchema.safeParse(proposal.details), [proposal.details])
  const request = useRequest(t)
  const [confirmed, setConfirmed] = useState(false)
  if (!parsed.success) return fallback
  const { project: proposed, goal, constraints, acceptanceScope, authorization } = parsed.data
  if (!isDirectHandoffAuthorization(authorization)) return fallback
  const { effective, revision } = project.preset
  const done = confirmed || decision?.phase === 'confirmed', dismissed = decision?.phase === 'dismissed'
  const list = (values: string[]): ReactNode => values.length ? <ul>{values.map((item, index) => <li key={index}>{item}</li>)}</ul> : t('empty')
  const showToken = (cap: number | null) => cap === null ? t('noCap') : cap.toLocaleString()
  return <section className="dt-chat-card" aria-label={t('chat.handoff')}>
    <strong>{t('chat.handoff')}</strong>
    <KeyValues rows={[
      [t('chat.project'), `${proposed.repository} · ${proposed.workspace}`], [t('chat.goal'), goal], [t('chat.constraints'), list(constraints)],
      [t('chat.acceptance'), list(acceptanceScope)], [t('chat.authorization'), authorization.scope],
      [t('chat.release'), authorization.release === 'authorized'
        ? `${authorization.releaseTarget.environment} / ${authorization.releaseTarget.target} · ${authorization.releaseTarget.scope}` : t('chat.noRelease')],
      [t('chat.preset'), `${t('presetWorkers')}: ${effective.maxWorkers} · ${t('presetProjectTokens')}: ${showToken(effective.projectTokens)} · ${t('presetTicketTokens')}: ${showToken(effective.ticketTokens)}`],
      [t('presetStagnation'), t('presetStagnationValue', { attempts: effective.stagnation.maxAttemptsWithoutProgress, seconds: effective.stagnation.idleSeconds })],
    ]} />
    {done ? <p role="status">{t('chat.handoffConfirmed')}</p> : dismissed ? <Hint>{t('chat.handoffDismissed')}</Hint> : <div className="dt-actions">
      <Button variant="primary" size="sm" disabled={request.busy || proposed.repository.toLowerCase() !== project.repository.toLowerCase()}
        onClick={() => void request.run(async () => {
          const result = await act('confirm', { projectId: project.projectId, revision })
          if (result?.status === 'settled' && result.decision.phase === 'confirmed') { setConfirmed(true); await refresh(); return }
          await refresh()
          const reason = result?.status === 'refused' ? result.reason : ''
          throw new Error(reason === 'stale-handoff' ? t('chat.handoffStale') : reason === 'preset-changed' ? t('chat.presetChanged')
            : reason === 'access-denied' || reason === 'handoff-unavailable' || reason === 'invalid-handoff' || reason === 'unavailable'
              ? t('chat.handoffUnavailable') : t('chat.actionUnconfirmed'))
        })}>{t('chat.confirmHandoff')}</Button>
      <Button size="sm" disabled={request.busy} onClick={() => void request.run(async () => {
        const result = await act('dismiss')
        if (result?.status !== 'settled') throw new Error(t('chat.actionUnconfirmed'))
      })}>{t('cancel')}</Button>
    </div>}
    {request.error && <p className="dt-error" role="alert">{request.error}</p>}
  </section>
}

/** A credential the Plan waits for: the controlled provider and the host verifier, never a secret field. */
export function CredentialCard({ action, call, t, refresh }: { action: Credential; call: Call; t: T; refresh: () => Promise<void> }) {
  const request = useRequest(t)
  const [verification, setVerification] = useState<Credential['verification']>()
  const provider = URL.parse(action.providerUrl ?? '')
  return <section className="dt-chat-card" aria-label={t('chat.credential')}>
    <strong>{t('chat.credential')} · {action.title}</strong>
    <Hint>{t('chat.credentialScope', { count: action.affectedNodes.length, id: action.credentialId })}</Hint>
    <Hint>{t('chat.noSecrets')}</Hint>
    <div className="dt-actions">
      {provider?.protocol === 'https:' && !provider.username && !provider.password && <ExternalLink href={provider.href}>{t('planDelivery.credentialProvider')}</ExternalLink>}
      {action.verifierConfigured && <Button size="sm" variant="outline" disabled={request.busy} onClick={() => void request.run(async () => {
        const entry = await call('GET attention/credentials/:id', { id: action.id })
        if (entry.status === 'verified') { setVerification(entry.verification); await refresh(); return }
        const result = await call('POST attention/credentials/:id/verify', { id: action.id, body: {} })
        setVerification(result.verification)
        await refresh()
      })}>{t('chat.verifyCredential')}</Button>}
    </div>
    {!action.verifierConfigured && <Hint>{t('chat.verifierUnavailable')}</Hint>}
    {(verification ?? action.verification) === 'failed' && <p className="dt-error" role="alert">{t('chat.credentialFailed')}</p>}
    {request.error && <p className="dt-error" role="alert">{request.error}</p>}
  </section>
}

function QuotaCard({ quota, revision, call, refresh, t }: {
  quota: Quota; revision: number; call: Call; refresh: () => Promise<void>; t: T
}) {
  const [input, setInput] = useState(''), [proposal, setProposal] = useState<Proposal>()
  const request = useRequest(t)
  const value = input.trim() ? Number(input) : NaN
  const label = t(quota.scope === 'project' ? 'presetProjectTokens' : 'presetTicketTokens')
  const changed = !!proposal && proposal.effectiveRevision !== revision
  return <section className="dt-chat-card" aria-label={label}>
    <strong>{quota.title} · {label}</strong>
    <Hint>{t(`chat.quota.${quota.reason}`)}</Hint>
    <Hint>{t('chat.currentQuota', { value: quota.limit === null ? t('noCap') : quota.limit.toLocaleString() })}</Hint>
    {quota.overridden ? <Hint>{t('chat.nodeQuota')}</Hint> : quota.reason !== 'reserved' && quota.limit !== null && <details>
      <summary>{t('chat.configureQuota')}</summary>
      {proposal && !changed && proposal.status === 'pending' ? <>
        <p>{t('chat.quotaProposal', { repository: proposal.repository, current: proposal.currentValue, proposed: proposal.proposedValue })}</p>
        <Hint>{t(quota.scope === 'project' ? 'chat.projectQuotaImpact' : 'chat.ticketQuotaImpact')}</Hint>
        <Button size="sm" variant="primary" disabled={request.busy} onClick={() => void request.run(async () => {
          try { setProposal(await call('POST settings-confirmations/:id/approve', { id: proposal.id, body: { revision: proposal.revision } })) }
          catch (failure) {
            const current = await call('GET settings-confirmations/:id', { id: proposal.id })
            setProposal(current)
            if (current.status !== 'approved') throw failure
          } finally { await refresh() }
        })}>{t('confirm')}</Button>
        <Button size="sm" disabled={request.busy} onClick={() => setProposal(undefined)}>{t('cancel')}</Button>
      </> : proposal?.status === 'approved' ? <p role="status">{t('saved')}</p> : <form className="dt-actions" onSubmit={event => {
        event.preventDefault()
        if (quota.limit === null || !Number.isSafeInteger(value) || value <= quota.limit) return
        void request.run(async () => { setProposal(await call('POST settings-confirmations', { body: { revision,
          change: { object: quota.scope === 'project' ? 'projectTokens' : 'ticketTokens', value } } })) })
      }}>
        <label>{t('chat.newQuota')} <input className="dt-input" type="number" required min={quota.limit + 1} step={1}
          value={input} onChange={event => setInput(event.target.value)} /></label>
        <Button type="submit" size="sm" variant="outline" disabled={request.busy}>{t('chat.reviewQuota')}</Button>
      </form>}
    </details>}
    {request.error && <p className="dt-error" role="alert">{request.error}</p>}
  </section>
}

export function AttentionCards({ project, refresh, t }: { project: Project; refresh: () => Promise<void>; t: T }) {
  const call = useMemo(() => caller(() => apiMessages(t), project.projectId), [t, project.projectId])
  if (!project.credentials.length && !project.quotas.length) return null
  return <div className="dt-chat-attention">
    {project.credentials.map(action => <CredentialCard key={action.id} action={action} call={call} t={t} refresh={refresh} />)}
    {project.quotas.map(quota => <QuotaCard key={JSON.stringify([quota.planId, quota.nodeId, quota.scope])}
      quota={quota} revision={project.preset.revision} call={call} refresh={refresh} t={t} />)}
  </div>
}
