/**
 * Plan-level delivery — verification, the retained artifact and any authorized release — shared by the Ticket page and the Plan node
 * drawer. It reads no panel context, so the conversation dock renders it with its own scoped call.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { PlanIntegrationView } from '../core/plan-integration.ts'
import { usePoll, type Call } from './api.ts'
import { Button, Tag, type TagTone } from './controls.tsx'
import { errorText, when, type T } from './text.ts'
import { ActionLink, ExternalLink, Hint, KeyValues, Section } from './widgets.tsx'

export function PlanDelivery({ call, t, planId, notify, action, explainEmpty = false }: {
  call: Call; t: T; planId: string
  /** Reports a failed download; without it the failure is shown under the block. */
  notify?: ((text: string) => void) | undefined
  action?: ReactNode
  /** Says plainly that no artifact exists yet instead of leaving the artifact rows out. */
  explainEmpty?: boolean
}) {
  // A call is bound to one mounted project: a download that finishes after a project switch is discarded.
  const scope = useRef(call)
  scope.current = call
  const mounted = useRef(true)
  const [downloading, setDownloading] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { data, error } = usePoll(() => call('GET plans/:id/delivery', { id: planId }), [call, planId])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const download = async () => {
    if (downloading || !data || !('artifact' in data)) return
    const start = call
    setDownloading(true)
    setFailure(undefined)
    try {
      const blob = await call('GET plans/:id/artifact', { id: planId })
      if (!mounted.current || scope.current !== start) return
      const href = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = href
      anchor.download = data.artifact.fileName
      anchor.style.display = 'none'
      document.body.append(anchor)
      try {
        anchor.click()
        window.setTimeout(() => URL.revokeObjectURL(href), 0)
      } catch (failed) {
        URL.revokeObjectURL(href)
        throw failed
      } finally { anchor.remove() }
    } catch (failed) {
      if (mounted.current && scope.current === start) {
        if (notify) notify(errorText(failed))
        else setFailure(errorText(failed))
      }
    } finally {
      if (mounted.current && scope.current === start) setDownloading(false)
    }
  }
  const statusLabel = (status: PlanIntegrationView['status']) => t(`planDelivery.status.${status}`)
  const statusTone: TagTone = data?.status === 'delivered' || data?.status === 'released' ? 'success'
    : data?.status === 'blocked' || data?.status === 'release-blocked' || data?.status === 'release-failed'
      || data?.status === 'released-unverified' || data?.status === 'released-artifact-unavailable' ? 'danger'
      : data?.status === 'verifying' || data?.status === 'releasing' ? 'info' : 'neutral'
  const version = data && 'version' in data ? data.version : undefined
  const run = data && 'run' in data ? data.run : undefined
  const artifact = data && 'artifact' in data ? data.artifact : undefined
  return <Section title={t('planDelivery.title')} icon="review" action={action}>
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    {!data && !error && <Hint>{t('loading')}</Hint>}
    {data && <>
      <div className="dt-row-meta"><Tag tone={statusTone}>{statusLabel(data.status)}</Tag>
        {'reason' in data && typeof data.reason === 'string' && <span>{t(`planDelivery.reason.${data.reason}`)}</span>}
        {data.status === 'awaiting-tickets' && <span>{t('planDelivery.waitingFor', { nodes: data.waitingFor.join(', ') })}</span>}
      </div>
      {explainEmpty && !artifact && <Hint>{t('plan.artifactNone')}</Hint>}
      {'release' in data && data.release && <KeyValues rows={[
        [t('planDelivery.release'), <span>{data.release.environment} · {data.release.target} · {data.release.scope}</span>],
        ...('releaseId' in data ? [[t('planDelivery.releaseId'), <span className="dt-mono">{data.releaseId}</span>] as [string, ReactNode]] : []),
      ]} />}
      {data.status === 'awaiting-release-credentials' && <div className="dt-row-meta dt-actions">
        <span>{t('planDelivery.credentialId')}: <span className="dt-mono">{data.credential.id}</span></span>
        <ExternalLink href={data.credential.providerUrl}>{t('planDelivery.credentialProvider')}</ExternalLink>
      </div>}
      {'deployment' in data && <KeyValues rows={[
        [t('planDelivery.deployment'), <span className="dt-mono">{data.deployment.id} · {data.deployment.sha}</span>],
        [t('planDelivery.sha256'), <span className="dt-mono">{data.deployment.sha256}</span>],
        [t('planDelivery.environmentCheck'), t(`planDelivery.environmentCheck.${data.status === 'released-unverified' &&
          data.verification.status === 'passed' ? 'unverified' : data.verification.status}`)],
      ]} />}
      {version && <KeyValues rows={[
        [t('planDelivery.repository'), <span className="dt-mono">{version.repository}</span>],
        [t('planDelivery.ref'), <span className="dt-mono">{version.ref}</span>],
        [t('planDelivery.sha'), <span className="dt-mono">{version.sha}</span>],
        [t('planDelivery.context'), <span className="dt-mono">{version.context}</span>],
        [t('planDelivery.workflow'), <span className="dt-mono">{version.workflowId}</span>],
        [t('planDelivery.configuration'), <span className="dt-mono">{version.configuration}</span>],
        [t('planDelivery.environment'), <span className="dt-mono">{version.environment}</span>],
      ]} />}
      {run && <>
        <KeyValues rows={[
          [t('planDelivery.run'), <span className="dt-mono">{run.id} · {t('planDelivery.attempt', { attempt: run.attempt })}</span>],
          [t('planDelivery.runStatus'), <span>{run.checks.map(check => `${check.name}: ${check.status}${check.conclusion ? ` / ${check.conclusion}` : ''}`).join(' · ') || t('empty')}</span>],
        ]} />
        <div className="dt-row-meta dt-actions">
          <ActionLink href={run.url} icon="external">{t('planDelivery.openActions')}</ActionLink>
          {run.checks.filter(check => check.url).map(check => <ExternalLink key={check.name} href={check.url!}>
            {t('planDelivery.openCheck', { name: check.name })}</ExternalLink>)}
        </div>
      </>}
      {artifact && <>
        <KeyValues rows={[
          [t('planDelivery.artifact'), <span className="dt-mono">{artifact.name} · {artifact.id}</span>],
          [t('planDelivery.fileName'), <span className="dt-mono">{artifact.fileName}</span>],
          [t('planDelivery.contentType'), <span className="dt-mono">{artifact.contentType}</span>],
          [t('planDelivery.size'), <span>{artifact.size.toLocaleString()} {t('planDelivery.bytes')}</span>],
        ]} />
        <div className="dt-row-meta dt-actions"><Button variant="outline" size="sm"
          disabled={downloading || 'artifactAvailable' in data && data.artifactAvailable === false}
          onClick={() => { void download() }}>{downloading ? t('loading') : t('planDelivery.download')}</Button></div>
      </>}
      {data.status === 'delivered' && <Hint>{t('planDelivery.deliveredAt', { time: when(data.verifiedAt, t('lang')) })}</Hint>}
      {(data.status === 'released' || data.status === 'released-artifact-unavailable') && <Hint>{t('planDelivery.environmentVerifiedAt',
        { time: when(data.verification.at, t('lang')) })}</Hint>}
      {data.status === 'released-unverified' && <Hint>{t('planDelivery.deployedAt', { time: when(data.deployment.at, t('lang')) })}</Hint>}
      {failure && <p className="dt-error" role="alert">{failure}</p>}
    </>}
  </Section>
}
