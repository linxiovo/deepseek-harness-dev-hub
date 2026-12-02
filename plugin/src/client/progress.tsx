/** Per-role delivery progress of the mounted project, summed from each registered plan's own stats. */
import { usePoll, type Call } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { Hint, LoadState, Section } from './widgets.tsx'

const PAGE = 100
/** A bound on how many plans one reading follows; past it the totals say they are partial instead of pretending to be whole. */
const MAX_PLANS = 500
interface Progress {
  backend: { delivered: number; total: number }
  frontend: { delivered: number; total: number }
  running: number
  awaitingHuman: number
  plans: number
  failed: number
  truncated: boolean
}
/**
 * Read every plan of the mounted project and sum its `stats` and `summary`.
 * A plan that cannot be read leaves the totals partial: the count of failures is shown and no zero is filled in.
 */
async function readProgress(call: Call): Promise<Progress> {
  const progress: Progress = { backend: { delivered: 0, total: 0 }, frontend: { delivered: 0, total: 0 }, running: 0,
    awaitingHuman: 0, plans: 0, failed: 0, truncated: false }
  let offset: number | undefined
  for (;;) {
    const page = await call('GET plans', { query: { limit: PAGE, ...offset === undefined ? {} : { offset } } })
    const results = await Promise.allSettled(page.items.map(item => call('GET plans/:id', { id: item.id })))
    for (const result of results) {
      if (result.status === 'rejected') { progress.failed++; continue }
      progress.plans++
      progress.running += result.value.summary.running
      progress.awaitingHuman += result.value.summary.awaitingHuman
      for (const role of ['backend', 'frontend'] as const) {
        progress[role].delivered += result.value.stats[role].delivered
        progress[role].total += result.value.stats[role].total
      }
    }
    const next = page.next_offset
    if (next === null || next === undefined) return progress
    if (progress.plans + progress.failed >= MAX_PLANS) { progress.truncated = true; return progress }
    // A cursor that does not advance would reread the same page forever.
    if (next <= (offset ?? -1)) return progress
    offset = next
  }
}

/** The Overview's progress block: a plan still `in-progress` with people to answer is shown as running work, never as stopped. */
export function ProgressOverview() {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => readProgress(call), [call], 30_000)
  const stat = (label: string, value: string | number) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span><span className="dt-stat-value">{value}</span>
  </span>
  const delivered = (role: { delivered: number; total: number }) => `${role.delivered} / ${role.total}`
  return <Section title={t('progressTitle')} action={<span className="dt-actions">
    <button type="button" className="dt-textlink dt-more-link" onClick={() => navigate({ page: 'plan' })}>{t('details')}</button>
    <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => { void reload() }}>{t('refreshLabel')}</Button>
  </span>}>
    <LoadState error={error} loading={!data} />
    {data && <div className="dt-stats">
      {stat(t('progressBackend'), delivered(data.backend))}
      {stat(t('progressFrontend'), delivered(data.frontend))}
      {stat(t('executingLabel'), data.running)}
      {stat(t('projectAwaiting'), data.awaitingHuman)}
      {stat(t('progressPlans'), data.plans)}
    </div>}
    {data && data.plans === 0 && data.failed === 0 && <Hint>{t('progressEmpty')}</Hint>}
    {data && data.failed > 0 && <Hint>{t('progressPartial', { count: data.failed })}</Hint>}
    {data?.truncated && <Hint>{t('progressTruncated', { count: MAX_PLANS })}</Hint>}
  </Section>
}
