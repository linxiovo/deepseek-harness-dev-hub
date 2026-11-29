import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { CliError, Commands } from '../src/infra/commands.ts'
import { githubKind } from '../src/sources/github.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { pollBoundTopic } from '../src/sources/feishu-loops.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { feishu, MEMBER, startManagedProject, startRuntime, type Host } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'
import type { MainlineRepair } from '../src/core/model.ts'
import type { MainlineIntent } from '../src/app/mainline-queue.ts'
import { defaultPrompts } from '../src/app/prompts.ts'
import { openPlanArtifact } from '../src/app/plan-artifacts.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const runCommand = Commands.prototype.run
const slug = 'acme/widgets'
const targetRef = 'refs/heads/main'
const productionTarget = { environment: 'production', target: 'widgets-production', scope: 'label service' }
const sandboxTarget = { environment: 'sandbox', target: 'widgets-local', scope: 'label service' }
const releaseFixture = fileURLToPath(new URL('./fixtures/plan-release-adapter.mjs', import.meta.url))
const canonicalUrl = `https://github.com/${slug}.git`
const hub = (tool: string, input: object) => h.runTool(h.runtime.masterId, tool, input)
const read = (resource: string) => hub('orchestrator_read', { resource })
const queue = (ticket_id: string, candidate: string) => hub('orchestrator_queue_merge', { ticket_id, candidate })
const delivery = (ticket: string) => read(`ticket/${ticket}/delivery-check`)

it('mounts the Mainline queue tool on the Hub but not on a Worker', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('mainline-auth', '@bot Fix the display label'))
  const args = { ticket_id: ticket.id, candidate: h.localGit!.base.sha }
  await expect(h.runTool(sessionId, 'orchestrator_queue_merge', args)).rejects.toThrow(/not registered/i)
  // Ineligible work must reach the Hub handler and be refused there, not fail as a missing tool.
  await expect(queue(ticket.id, args.candidate)).rejects.toThrow(/registered Plan Ticket/i)
})

it('keeps Plan completion waiting for formally delivered Tickets', async () => {
  const { id, workers: { trim } } = await registerPlan({ start: ['trim'] })
  const resource = `plan/${id}/delivery`
  await h.runTool(trim.session, 'orchestrator_report', { state: 'ready', summary: 'Local checks are green.' })
  await h.runtime.idle()
  expect(await read(resource)).toMatchObject({ planId: id, status: 'awaiting-tickets',
    waitingFor: ['trim', 'lowercase', 'combined-check'] })
  expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toEqual([])
}, 90_000)

const claimIdentity = z.object({ ticketId: z.string(), assignmentId: z.string(), session: z.string() })
type Worker = z.infer<typeof claimIdentity> & { directory: string }
type Pull = { sha: string; base: string; branch: string; closed: boolean }

const write = (dir: string, path: string, body: string) => writeFileSync(join(dir, path), body)
const routeDoc = 'docs/labels.md'
const contractDoc = 'docs/label-contract.md'
const labelFile = 'label.mjs'
const exampleFile = 'label.example.json'

/** One overlapping line in code and one in the actual Doc Tree navigation route. */
function formatLabel(directory: string, expression: string, contract: string) {
  write(directory, labelFile, `export const label = value => ${expression}\n`)
  write(directory, routeDoc, `# Labels\n\n| Name | Responsibility | Path |\n| --- | --- | --- |\n| Label | ${contract} | [Contract](label-contract.md) |\n`)
  write(directory, contractDoc, `# Public label formatter\n\n${contract}.\n`)
}

function commit(directory: string, message: string) {
  const { git } = h.localGit!
  git('-C', directory, 'add', '--all')
  git('-C', directory, 'commit', '-qm', message)
  return git('-C', directory, 'rev-parse', 'HEAD')
}

function mainlineRepository() {
  const { repository, git } = h.localGit!
  mkdirSync(join(repository, 'docs'))
  write(repository, 'DOCS.md', '# Documentation\n\n- [Label documentation](docs/labels.md)\n')
  formatLabel(repository, 'value', 'Display labels unchanged')
  const base = commit(repository, 'Define the original label contract')
  const remote = join(h.directory, 'remote.git')
  git('init', '-q', '--bare', '--initial-branch=main', remote)
  git('push', remote, `HEAD:${targetRef}`)
  const tip = () => git('-C', remote, 'rev-parse', targetRef)
  const runGit = (commands: Commands, args: string[], cwd: string) => runCommand.call(commands, 'git',
    args.includes(canonicalUrl) ? ['-c', 'protocol.file.allow=always', ...args.map(arg => arg === canonicalUrl ? remote : arg)] : args, cwd)
  return { repository, git, base, remote, tip, runGit }
}

const labelNodes = ['trim', 'lowercase'] as const
type LabelNode = typeof labelNodes[number]

async function registerPlan<Node extends LabelNode>({ start, checkDependsOn = labelNodes }: {
  start: readonly Node[]
  checkDependsOn?: readonly LabelNode[]
}) {
  const criteria = [
    { statement: 'Trim label whitespace', observable: 'A padded label loses its surrounding spaces', delivery: 'backend' },
    { statement: 'Lowercase labels', observable: 'A mixed-case label becomes lowercase', delivery: 'backend' },
    { statement: 'Check the combined formatter', observable: 'A mixed-case padded label is lowercase and unpadded', delivery: 'backend' },
  ]
  const brief = { project: { repository: slug, workspace: h.localGit!.repository }, goal: 'Normalize display labels.', constraints: [],
    acceptanceScope: criteria.map(item => item.statement), authorization: { scope: 'Normalize display labels', release: 'not-authorized' } }
  const confirmation = JSON.stringify({ confirmed: true, brief })
  h.sendUserMessage(h.runtime.masterId, confirmation)
  const { id } = await hub('orchestrator_handoff_confirm', { ...brief, confirmation }) as { id: string }
  await h.idlePlanning()
  const { spec } = await h.runTool(`planner-${id}`, 'orchestrator_spec_publish', { handoffId: id,
    body: 'Trim labels and lowercase them. Independently verify the composed behavior.', acceptance: criteria,
    testInterfaces: [{ seam: 'label()', kind: 'existing', note: 'Call the exported public formatter.' }], outOfScope: [] }) as { spec: { id: string } }
  await h.runtime.idle()
  const nodes = [
    { id: 'trim', acceptance: [1], blockedBy: [] },
    { id: 'lowercase', acceptance: [2], blockedBy: [] },
    { id: 'combined-check', acceptance: [3], blockedBy: checkDependsOn },
  ].map(node => ({ ...node, featureId: node.id, title: node.id, role: 'backend', demonstration: 'Call the public label formatter.' }))
  await h.runTool(`splitter-${id}`, 'orchestrator_plan_register', { handoffId: id, specId: spec.id,
    features: nodes.map(node => ({ id: node.id, kind: 'backend' })), nodes })

  const dispatch = (nodeId: string) => hub('orchestrator_plan_dispatch', { planId: id, nodeId })
  const claims = await Promise.all(start.map(async node => {
    const result = await dispatch(node)
    return { node, claim: claimIdentity.parse(result.claim) }
  }))
  await h.runtime.idle()
  const workers = await Promise.all(claims.map(async ({ node, claim }) => {
    const { directory } = await read(`ticket/${claim.ticketId}`)
    expect(directory).toEqual(expect.any(String))
    return [node, { ...claim, directory: String(directory) }] as const
  }))
  return { id, workers: Object.fromEntries(workers) as Record<Node, Worker>, dispatch }
}

async function registerSingleIntegrationPlan(release: 'authorized' | 'not-authorized' = 'not-authorized', releaseTarget = productionTarget) {
  const acceptance = [{ statement: 'Trim display labels', observable: 'A padded label has no surrounding spaces', delivery: 'backend' }]
  const brief = { project: { repository: slug, workspace: h.localGit!.repository }, goal: 'Trim display labels.', constraints: [],
    acceptanceScope: [acceptance[0]!.statement], authorization: release === 'authorized'
      ? { scope: 'Trim display labels', release, releaseTarget }
      : { scope: 'Trim display labels', release } }
  const confirmation = JSON.stringify({ confirmed: true, brief })
  h.sendUserMessage(h.runtime.masterId, confirmation)
  const { id } = await hub('orchestrator_handoff_confirm', { ...brief, confirmation }) as { id: string }
  await h.idlePlanning()
  const { spec } = await h.runTool(`planner-${id}`, 'orchestrator_spec_publish', { handoffId: id, body: brief.goal, acceptance,
    testInterfaces: [{ seam: 'label()', kind: 'existing', note: 'Call the public formatter.' }], outOfScope: [] }) as { spec: { id: string } }
  await h.runtime.idle()
  await h.runTool(`splitter-${id}`, 'orchestrator_plan_register', { handoffId: id, specId: spec.id,
    features: [{ id: 'integration', kind: 'backend' }],
    nodes: [{ id: 'integration', featureId: 'integration', title: 'integration', role: 'backend', acceptance: [1],
      demonstration: 'Run the public formatter.', blockedBy: [] }] })
  const result = await hub('orchestrator_plan_dispatch', { planId: id, nodeId: 'integration' })
  const claim = claimIdentity.parse(result.claim)
  await h.runtime.idle()
  const ticket = await read(`ticket/${claim.ticketId}`)
  expect(ticket.directory).toEqual(expect.any(String))
  return { id, worker: { ...claim, directory: String(ticket.directory) } as Worker }
}

async function delivered(plan: string, nodeId: string, worker: Worker, intent: Record<string, unknown>, base: string, candidate: string, integration: string, actual = integration) {
  const { ended, state } = await read(`ticket/${worker.ticketId}`)
  expect(state).toBe('merged')
  expect(ended).toMatchObject({ by: 'delivery', at: expect.any(String) })
  expect(intent.generation).toEqual(expect.any(Number))
  const node = await read(`plan/${plan}/node/${nodeId}`)
  expect(node).toMatchObject({ status: 'delivered', delivery: { receiptId: intent.id, ticketId: worker.ticketId, assignmentId: worker.assignmentId,
    base, generation: intent.generation, candidate, integration, actual, verifiedAt: expect.any(String) } })
  expect(await delivery(worker.ticketId)).toMatchObject({ formal_delivery: { status: 'delivered', receipt: node.delivery } })
  return { ended, receipt: node.delivery }
}

// Count what actually arrived, including unexpected launches into a second Worker Session.
const combinedAssignments = () => h.deliveries.mock.calls.flatMap(([call]) => {
  if (!call.sessionId.startsWith('worker-') || !call.text.startsWith('{')) return []
  const message = JSON.parse(call.text)
  return message.title === 'combined-check' ? [{ ticketId: message.ticket_id, session: call.sessionId }] : []
})

async function claimCombined(plan: string, dispatch: (nodeId: string) => Promise<Record<string, unknown>>) {
  const [first, replay] = await Promise.all([dispatch('combined-check'), dispatch('combined-check')])
  const claim = claimIdentity.parse(first.claim)
  expect([first.reused, replay.reused].sort()).toEqual([false, true])
  expect(replay).toMatchObject({ claim })
  await h.runtime.idle()
  expect(await read(`plan/${plan}/node/combined-check`)).toMatchObject({ status: 'running', claim })
  expect(combinedAssignments()).toEqual([{ ticketId: claim.ticketId, session: claim.session }])
  return claim
}

const accept = ({ session }: Worker, candidate: string, criterion: string, evidence: string) =>
  h.runTool(session, 'orchestrator_retro_evidence', { candidate, kind: 'acceptance',
    results: [{ id: criterion, status: 'passed', evidence: [evidence] }] })

const runLabelCheck = (directory: string, input: string, output: string) => {
  const check = `import assert from 'node:assert/strict'; import { label } from './label.mjs'; assert.equal(label(${JSON.stringify(input)}), ${JSON.stringify(output)})`
  const args = ['--input-type=module', '-e', check]
  const result = spawnSync(process.execPath, args, { cwd: directory, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return `node --input-type=module -e ${JSON.stringify(check)}`
}

async function reviewAndTest(worker: Worker, plan: string, base: string, candidate: string, expected: string) {
  for (const axis of ['standards', 'spec'] as const) {
    const { session } = worker
    const reviewer = await h.reviewSubagent(session, axis)
    const result = await h.runTool(reviewer, 'orchestrator_review_submit', { candidate, axis,
      basis: [axis === 'standards' ? 'DOCS.md' : `spec/${plan}`], conclusion: 'passed',
      summary: 'Checked the public formatter and its documented contract.', blockers: [] })
    expect(result).toMatchObject({ evidence: { base, candidate, reviewer_session: reviewer } })
  }
  const command = runLabelCheck(worker.directory, '  ALERT  ', expected)
  const test = await h.runTool(worker.session, 'orchestrator_test_evidence', { candidate, scope: 'focused', reason: 'The label() export is the only changed behavior.', red: null,
    checks: [{ directory: '.', command, status: 'passed', observed: 'exit 0' }] })
  expect(test).toMatchObject({ base, candidate, result: 'reported_passed', read: expect.any(String) })
  return String(test.read)
}

const inspectDocs = (worker: Worker, candidate: string) => h.runTool(worker.session, 'orchestrator_doc_impact', {
  candidate, root: 'DOCS.md', routes: [routeDoc], leaves: [contractDoc],
  impact: { kind: 'updated', documents: [routeDoc, contractDoc], contracts: [contractDoc] },
})

const retro = (worker: Worker, candidate: string, event: object) => h.runTool(worker.session, 'orchestrator_retro_evidence', { candidate, ...event })

async function recordEvidence(worker: Worker, plan: string, base: string, candidate: string, criterion: string, expected: string, staleTest?: string) {
  const test = await reviewAndTest(worker, plan, base, candidate, expected)
  await expect(inspectDocs(worker, candidate)).resolves.toMatchObject({ base, candidate, structure: 'checked', issues: [] })
  // A same-base repair carries its first retro; the affected tests, route, acceptance and final retro must be fresh.
  if (!staleTest) await retro(worker, candidate, { kind: 'first-retro', findings: [] })
  if (staleTest) await expect(accept(worker, candidate, criterion, staleTest)).rejects.toThrow(/match the current revision/i)
  await accept(worker, candidate, criterion, test)
  await retro(worker, candidate, { kind: 'final-retro', findings: [] })
  return test
}

it('stages shared rules without applying them to running Tickets or permitting an ordinary mixed candidate', async () => {
  const { base } = mainlineRepository()
  const { id, workers: { trim, lowercase } } = await registerPlan({ start: ['trim', 'lowercase'] })
  const config = { ...defaultPrompts(), skills: { release: 'Review release notes independently.' } }
  expect(await h.api('PUT', 'prompts', { config, baseRevision: 0 })).toMatchObject({ status: 400 })
  expect(await h.api('PUT', 'prompts', { config, baseRevision: 0, maintenanceTicketId: trim.ticketId }))
    .toMatchObject({ status: 409 })
  expect(await h.api('GET', 'prompts')).toMatchObject({ status: 200, body: { revision: 0 } })
  for (const worker of [trim, lowercase]) {
    const result = await h.runTool(worker.session, 'orchestrator_read', { resource: 'prompts/current' })
    expect(String(result.text)).toMatch(/^\{"revision":0,/)
  }
  mkdirSync(join(trim.directory, '.dsh-superagent'))
  write(trim.directory, '.dsh-superagent/rules.json', JSON.stringify(config))
  formatLabel(trim.directory, 'value.trim()', 'Trim labels before display')
  const candidate = commit(trim.directory, 'Mix ordinary work and a shared rule change')
  await recordEvidence(trim, id, base, candidate, '1', 'ALERT')
  await expect(queue(trim.ticketId, candidate)).rejects.toThrow(/shared_rules_not_isolated/)
}, 120_000)

it('publishes isolated shared rules once after verified delivery, even when the write receipt is interrupted', async () => {
  await h.stop()
  const previous = { ...defaultPrompts(), skills: { release: 'Check the old release checklist.', retired: 'Use the legacy checklist.' } }
  h = await startRuntime(store => {
    store.set(KV.prompts.version(0), { revision: 0, previousRevision: null, savedAt: '', source: 'defaults', config: defaultPrompts() })
    store.set(KV.prompts.version(1), { revision: 1, previousRevision: 0, savedAt: '', source: 'panel', config: previous })
    store.set(KV.prompts.revision, 1)
  })
  const { git, base, runGit, tip } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const { workers: { trim, lowercase } } = await registerPlan({ start: ['trim', 'lowercase'] })
  const goal = 'Publish updated shared rules without affecting running Tickets.'
  const brief = { project: { repository: slug, workspace: h.localGit!.repository }, goal, constraints: [], acceptanceScope: [goal],
    authorization: { scope: 'Review and publish only the shared rule manifest', release: 'not-authorized' } }
  const confirmation = JSON.stringify({ confirmed: true, brief })
  h.sendUserMessage(h.runtime.masterId, confirmation)
  const { id } = await hub('orchestrator_handoff_confirm', { ...brief, confirmation }) as { id: string }
  await h.idlePlanning()
  const { spec } = await h.runTool(`planner-${id}`, 'orchestrator_spec_publish', { handoffId: id, body: goal,
    acceptance: [{ statement: goal, observable: 'The reviewed revision becomes available to new Tickets only', delivery: 'backend' }],
    testInterfaces: [{ seam: 'GET prompts', kind: 'existing', note: 'Read active and pending revisions.' }], outOfScope: [] }) as { spec: { id: string } }
  await h.runtime.idle()
  await h.runTool(`splitter-${id}`, 'orchestrator_plan_register', { handoffId: id, specId: spec.id,
    features: [{ id: 'rules', kind: 'backend' }], nodes: [{ id: 'rules', featureId: 'rules', title: 'Maintain shared rules', role: 'backend',
      demonstration: 'Show the active revision and the retained Ticket pin.', acceptance: [1], blockedBy: [] }] })
  const claim = claimIdentity.parse((await hub('orchestrator_plan_dispatch', { planId: id, nodeId: 'rules' })).claim)
  await h.runtime.idle()
  const worker = { ...claim, directory: String((await read(`ticket/${claim.ticketId}`)).directory) }
  const config = { ...defaultPrompts(), scope: 'Verify the approved release notes before reporting.',
    skills: { release: 'Read release notes.', retired: 'This skill is disabled.' }, disabledSkills: ['retired'],
    admissionRules: [{ id: 'release-note', name: 'Release notes', enabled: true, instruction: 'Validate release notes.' }] }
  const proposal = { config, baseRevision: 1, maintenanceTicketId: worker.ticketId }
  expect(await h.api('PUT', 'prompts', { ...proposal, config: { ...config, runLimits: { projectTokens: 999999 } } })).toMatchObject({ status: 400 })
  const policy = JSON.parse(String((await read('settings/policy')).text))
  expect(await h.api('PUT', 'settings/policy', { revision: policy.revision, value: { ...policy.value, rules: [] } }))
    .toMatchObject({ status: 400, body: { code: 'ruleMaintenanceRequired' } })
  expect(await h.api('PUT', 'prompts', proposal)).toMatchObject({ status: 200, body: { revision: 2, effect: 'pending-review' } })
  expect(await h.api('PUT', 'prompts', proposal)).toMatchObject({ status: 200, body: { revision: 2 } })
  expect(await h.api('GET', 'prompts?revision=2')).toMatchObject({ status: 200, body: {
    revision: 1, shownState: 'pending', current: { config }, effective: { config: previous },
  } })
  mkdirSync(join(worker.directory, '.dsh-superagent'))
  write(worker.directory, '.dsh-superagent/rules.json', JSON.stringify(config))
  const candidate = commit(worker.directory, 'Review a shared rule version in isolation')
  const branch = git('-C', worker.directory, 'branch', '--show-current')
  await expect(queue(worker.ticketId, candidate)).rejects.toThrow(/dual-review/)
  for (const axis of ['standards', 'spec'] as const) {
    const reviewer = await h.reviewSubagent(worker.session, axis)
    expect(h.mountedSkills.get(reviewer)?.get('dsh-worker-code-review')).toContain('orchestrator_review_submit')
    expect(h.mountedSkills.get(reviewer)?.get('dsh-superagent-release')).toBe(previous.skills.release)
    await h.runTool(reviewer, 'orchestrator_review_submit', { candidate, axis,
      basis: [axis === 'standards' ? 'DOCS.md' : `spec/${id}`], conclusion: 'passed',
      summary: 'The change is limited to the proposed shared rule manifest.', blockers: [] })
  }
  const test = await h.runTool(worker.session, 'orchestrator_test_evidence', { candidate, scope: 'focused',
    reason: 'Check the exact committed proposal.', red: null, checks: [{ directory: '.', command: 'git show HEAD:.dsh-superagent/rules.json',
      status: 'passed', observed: 'The committed rule configuration matches the proposal.' }] })
  expect(JSON.parse(git('-C', worker.directory, 'show', 'HEAD:.dsh-superagent/rules.json'))).toEqual(config)
  await h.runTool(worker.session, 'orchestrator_doc_impact', { candidate, root: 'DOCS.md', routes: [routeDoc], leaves: [contractDoc],
    impact: { kind: 'unchanged', reason: 'Only the isolated rules manifest changes; the target repository documentation is unchanged.' } })
  await retro(worker, candidate, { kind: 'first-retro', findings: [] })
  await accept(worker, candidate, '1', String(test.read))
  await retro(worker, candidate, { kind: 'final-retro', findings: [] })
  await expect(queue(worker.ticketId, candidate)).rejects.toThrow(/required_ci/)
  const source = JSON.parse(String((await read('settings/source:github')).text))
  const removeCheck = { revision: source.revision, value: { ...source.value,
    config: { ...source.value.config, requiredChecks: [] } } }
  await expect(hub('orchestrator_settings_save', { ...removeCheck, block: 'source', source: 'github' })).rejects.toThrow(/required CI checks/)
  expect(await h.api('PUT', 'settings/source:github', removeCheck)).toMatchObject({ status: 200 })
  await expect(queue(worker.ticketId, candidate)).rejects.toThrow(/required_ci/)
  ci.publish(candidate, undefined, branch)
  const restoreRun = ci.saveRun(candidate)
  await h.runTool(worker.session, 'orchestrator_report', { state: 'ready', summary: 'The independently reviewed manifest is ready.' })
  const pushed = Promise.withResolvers<void>(), lifetime = h.runtime.lifetime
  let writes = 0
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (!args.includes(canonicalUrl) || !args.includes('push')) return runGit(this, args, cwd)
    writes++
    await runGit(this, args, cwd)
    ci.withdraw(candidate)
    pushed.resolve()
    return interruptedByRestart(lifetime)
  })
  const intent = await queue(worker.ticketId, candidate)
  await Promise.race([pushed.promise, h.runtime.idle().then(() => { throw new Error('The queued rule change never reached the push') })])
  expect(tip()).not.toBe(base)
  expect(await read(`ticket/${worker.ticketId}`)).toMatchObject({ mainline: { status: 'applying' } })
  expect(await h.api('GET', 'prompts')).toMatchObject({ status: 200, body: { revision: 1 } })
  await h.restart()
  await h.runtime.idle()
  expect(await delivery(worker.ticketId)).toMatchObject({ formal_delivery: { status: 'blocked', missing: ['required_ci'] } })
  expect(await h.api('GET', 'prompts')).toMatchObject({ body: { revision: 1 } })
  restoreRun()
  await queue(worker.ticketId, candidate)
  await h.runtime.idle()
  expect(await delivery(worker.ticketId)).toMatchObject({ formal_delivery: { status: 'delivered' } })
  await delivered(id, 'rules', worker, intent, base, candidate, tip())
  expect(writes).toBe(1)
  expect(await h.api('GET', 'prompts')).toMatchObject({ status: 200, body: { revision: 2, shownState: 'active', effective: { config } } })
  expect(await h.api('PUT', 'prompts', proposal)).toMatchObject({ status: 409 })
  expect(JSON.parse(String((await read('settings/policy')).text)).value.rules).toEqual(config.admissionRules)
  for (const existing of [trim, lowercase]) {
    expect(await read(`ticket/${existing.ticketId}`)).toMatchObject({ rules_revision: 1 })
    expect(await h.runTool(existing.session, 'orchestrator_read', { resource: 'prompts/current' }))
      .toMatchObject({ resource: 'prompts/1' })
    await expect(h.runTool(existing.session, 'orchestrator_read', { resource: 'prompts/2' })).rejects.toThrow(/inaccessible prompt version/)
    expect(h.mountedSkills.get(existing.session)?.get('dsh-worker-code-review')).toContain('orchestrator_review_submit')
    expect(h.mountedSkills.get(existing.session)?.get('dsh-superagent-release')).toBe(previous.skills.release)
    expect(h.mountedSkills.get(existing.session)?.get('dsh-superagent-retired')).toBe(previous.skills.retired)
  }
  const fresh = await h.acceptedTicket(feishu('use-new-rules', '@bot Add a release note'))
  expect(h.mountedSkills.get(fresh.sessionId)?.get('dsh-superagent-release')).toBe(config.skills.release)
  expect(h.mountedSkills.get(fresh.sessionId)?.has('dsh-superagent-retired')).toBe(false)
  let body = '', offset = 0
  do {
    const page = await h.runTool(fresh.sessionId, 'orchestrator_read', { resource: 'prompts/current', offset })
    body += String(page.text)
    offset = Number(page.next_offset)
  } while (offset > 0)
  expect(JSON.parse(body)).toMatchObject({ revision: 2, config })
}, 160_000)

// Fault setup only: the API intentionally has no eraser for a verified observation. Each replay starts
// with the same authentic history, minus exactly one record; keep old candidate records in place.
function evidenceLoss(worker: Worker, candidate: string, findingCandidate: string) {
  const { tickets } = h.runtime.store
  const baseline = tickets.get(worker.ticketId)!
  const ledger = baseline.deliveryCheck!
  const reviews = baseline.assignments.find(item => item.id === worker.assignmentId)!.reviews!
  return (omit?: 'standards' | 'spec' | 'acceptance' | 'docs' | 'tests' | 'repair' | 'first-retro' | 'final-retro') => {
    const ticket = tickets.get(worker.ticketId)!
    const assignment = ticket.assignments.find(item => item.id === worker.assignmentId)!
    assignment.reviews = { ...reviews, evidence: reviews.evidence.filter(item => item.candidate !== candidate || item.axis !== omit) }
    ticket.deliveryCheck = { events: ledger.events.filter(item => item.kind !== omit ||
      item.revision.candidate !== (omit === 'first-retro' ? findingCandidate : candidate)) }
    tickets.save(ticket)
  }
}

async function configureCI() {
  const source = await read('settings/source:github')
  const { revision, value } = JSON.parse(String(source.text))
  const active = (await h.api('GET', 'projects')).body?.activeProjectId
  expect(await h.api('PUT', 'settings/source:github', { revision,
    value: { ...value, config: { ...value.config, requiredChecks: [{ id: 'build', workflowId: '4' }] } } },
  typeof active === 'string' ? active : undefined)).toMatchObject({ status: 200 })
}

const maintenanceText = 'Correct the label “Widgtes” to “Widgets”.'
const maintenanceVerdict = (text = maintenanceText) => ({ kind: 'plan', scope: text, intentEvidence: text,
  direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: text },
  ruleAssessments: [{ rule_id: 'copy', matched: true, reason: 'Correct an exact spelling.' }, { rule_id: 'visual', matched: false, reason: 'No styling.' }],
  spec: { body: text, acceptance: [{ statement: text, observable: 'The formatter returns “Widgets”.', delivery: 'backend' }],
    testInterfaces: [{ seam: 'label()', kind: 'existing', note: 'Call the formatter with the title label.' }], outOfScope: [] },
  draft: { features: [{ id: 'label', kind: 'backend' }], nodes: [{ id: 'label', featureId: 'label', title: 'Correct the label',
    role: 'backend', acceptance: [1], blockedBy: [], demonstration: 'Read the corrected label.' }] } })
const decideMaintenance = (verdict: object, event_id?: string) => hub('orchestrator_maintenance', { event_id, verdict })
const maintenanceCandidates = () => h.jsonRelays(h.runtime.masterId, 'maintenance-candidate')

async function exerciseGithubAndHarnessMaintenance(projectId: string, deliveredPlan: string, original: Worker) {
  const { revision, value } = JSON.parse(String((await read('settings/source:github')).text))
  expect(await h.api('PUT', 'settings/source:github', { revision, value: { ...value, config: { ...value.config, observeComments: true } } }, projectId))
    .toMatchObject({ status: 200 })
  const source = () => h.runtime.context(githubKind)
  const comment = (id: number, text: string, repository = slug, number = 31) => commentTrigger({ id, body: text, user: { login: 'alice' },
    html_url: `https://github.com/${repository}/issues/${number}#issuecomment-${id}`, created_at: new Date().toISOString() },
  { number, isPr: false }, 'conversation', 'agent-bot')
  const foreign = comment(501, maintenanceText, 'other/widgets'), quoted = comment(502, `> ${maintenanceText}`)
  const chat = comment(503, 'Thanks for the update!'), request = comment(504, maintenanceText)
  for (const trigger of [foreign, quoted, chat, request]) await source().receive(trigger)
  await h.idleRelay()
  expect(await read('tickets')).toMatchObject({ items: [expect.objectContaining({ ticket_id: original.ticketId })] })
  expect(maintenanceCandidates()).toEqual([chat, request].map(trigger => expect.objectContaining({ event_id: trigger.id })))
  for (const trigger of [foreign, quoted]) await expect(decideMaintenance(maintenanceVerdict(), trigger.id)).rejects.toThrow()
  await expect(h.route({ kind: 'attach', ticket_id: original.ticketId, trigger_id: request.id })).rejects.toThrow(/read.only|maintenance/i)
  expect(await decideMaintenance({ kind: 'ignore', reason: 'Not a work request.' }, chat.id)).toMatchObject({ status: 'ignored' })
  await expect(hub('orchestrator_settings_save', { block: 'pause', value: { paused: false }, revision: 0 }))
    .rejects.toThrow(/operator/i)
  // The project retains the pending event even after its Hub relay was sent and the process restarted.
  await h.restart()
  await h.idleRelay()
  expect(h.jsonRelays(h.runtime.masterId, 'maintenance-pending')).toEqual([expect.objectContaining({ read: 'maintenance' })])
  expect(await read('maintenance')).toMatchObject({ items: [expect.objectContaining({ event_id: request.id })] })
  const verdict = maintenanceVerdict()
  await expect(decideMaintenance({ ...verdict, ruleAssessments: verdict.ruleAssessments.map(rule => ({ ...rule, matched: false })) }, request.id))
    .rejects.toThrow(/rule/i)
  const result = await decideMaintenance(verdict, request.id)
  const planId = z.string().parse(result.planId)
  expect(planId).not.toBe(deliveredPlan)
  expect(await read(`plan/${planId}`)).toMatchObject({ nodes: [{ id: 'label', blockedBy: [], status: 'waiting-for-slot' }] })
  const { claim } = await hub('orchestrator_plan_dispatch', { planId, nodeId: 'label' })
  const { ticketId } = claimIdentity.parse(claim)
  await h.runtime.idle()
  const details = await read(`ticket/${ticketId}`)
  expect(details).toMatchObject({ directory: expect.any(String), plan: { plan_id: planId, node_id: 'label' } })
  expect(details.directory).not.toBe(original.directory)
  const pull = { source: 'github', id: '41' }
  source().tickets.bindThread(ticketId, pull, true)
  const review = commentTrigger({ id: 401, state: 'CHANGES_REQUESTED', body: 'Keep the spacing stable.', user: { login: 'alice' },
    html_url: `https://github.com/${slug}/pull/41#pullrequestreview-401`, submitted_at: new Date().toISOString() },
  { number: 41, isPr: true }, 'review', 'agent-bot')
  await source().receive(review)
  expect(h.runtime.store.tickets.get(ticketId)?.inputs).toContainEqual(expect.objectContaining({ triggerId: review.id, context: true }))
  await expect(decideMaintenance(verdict, review.id)).rejects.toThrow(/authorization/i)
  expect(await source().receive(request)).toBe('duplicate')
  const repeated = comment(505, maintenanceText)
  await source().receive(repeated)
  expect(await read(`maintenance/${repeated.id}`)).toMatchObject({ status: 'associated', planId, ticketIds: [ticketId] })
  const paraphrased = 'The heading needs the same spelling correction.'
  const paraphrase = comment(506, paraphrased)
  await source().receive(paraphrase)
  const existing = { kind: 'existing', ticketId, intentEvidence: paraphrased, ruleAssessments: verdict.ruleAssessments }
  expect(await decideMaintenance(existing, paraphrase.id)).toMatchObject({ status: 'associated', ticketIds: [ticketId] })
  const otherIssue = comment(507, maintenanceText, slug, 32)
  await source().receive(otherIssue)
  expect(await read(`maintenance/${otherIssue.id}`)).toMatchObject({ status: 'pending' })
  expect(await decideMaintenance(verdict, otherIssue.id)).toMatchObject({ status: 'registered', planId: expect.not.stringMatching(planId) })
  expect(await read(`ticket/${original.ticketId}`)).toMatchObject({ ended: { by: 'delivery' } })
  h.sendUserMessage(h.runtime.masterId, maintenanceText)
  expect(await decideMaintenance({ ...existing, intentEvidence: maintenanceText })).toMatchObject({ status: 'associated', ticketIds: [ticketId] })
  const direct = 'Correct the label “Accoutns” to “Accounts”.'
  h.sendUserMessage(h.runtime.masterId, direct)
  const harnessPlan = await decideMaintenance(maintenanceVerdict(direct))
  expect(harnessPlan).toMatchObject({ status: 'registered' })
  expect(harnessPlan.planId).not.toBe(planId)
  expect(await read(`plan/${harnessPlan.planId}`)).toMatchObject({ nodes: [{ id: 'label', status: 'waiting-for-slot' }] })
  const oldId = h.runtime.masterId, old = h.agents.get(oldId)!
  old.status = 'running'
  const rotating = h.runtime.rotateHub()
  const transferred = 'Correct the label “Setings” to “Settings”.'
  try {
    old.followup(freezeMessage({ id: MessageId('maintenance-during-rotation'), role: 'user',
      source: { kind: 'user', rpcId: 'maintenance-rpc' }, content: [{ type: 'text', text: transferred }] }))
  } finally { old.status = 'idle' }
  await rotating
  const { items } = z.object({ items: z.array(z.object({ event_id: z.string() })) }).parse(await read('maintenance'))
  expect(items).toHaveLength(1)
  const transferId = items[0]!.event_id
  expect(await read(`maintenance/${transferId}`)).toMatchObject({ actor: { source: 'harness', id: oldId }, text: transferred })
  await expect(decideMaintenance(maintenanceVerdict(transferred))).rejects.toThrow(/direct Harness/i)
  const transferredPlan = await decideMaintenance(maintenanceVerdict(transferred), transferId)
  expect(transferredPlan).toMatchObject({ status: 'registered' })
  expect(await decideMaintenance(maintenanceVerdict(transferred), transferId)).toEqual(transferredPlan)
  const coordinated = 'Restore the label “Widgets” in the API and the page.'
  h.sendUserMessage(h.runtime.masterId, coordinated)
  const cross = maintenanceVerdict(coordinated), provider = cross.draft.nodes[0]!
  const frontend = { ...provider, id: 'page', role: 'frontend', blockedBy: [provider.id] }
  const draft = { features: [{ id: 'label', kind: 'cross-end' }], nodes: [provider, frontend] }
  const spec = { ...cross.spec, acceptance: cross.spec.acceptance.map(item => ({ ...item, delivery: 'cross-end' })) }
  await expect(decideMaintenance({ ...cross, spec, draft })).rejects.toThrow(/interfaceContract/i)
  const paired = await decideMaintenance({ ...cross, spec, draft: { ...draft, nodes: [{ ...provider,
    interfaceContract: { path: contractDoc, requirements: 'Document the API label and its public check.' } }, frontend] } })
  expect(await read(`plan/${paired.planId}`)).toMatchObject({ nodes: [{ id: 'label', status: 'waiting-for-slot' },
    { id: 'page', status: 'blocked', waiting_on: ['label'] }] })
}

async function exerciseBoundMaintenance(projectId: string) {
  const source = () => h.runtime.context(feishuKind)
  const native = (id: string, text: string, overrides = {}) => feishu(id, text,
    { create_time: String(Date.now()), mentions: [], message_type: 'text', ...overrides })
  const root = native('600', 'Independent project discussion')
  await source().receive(root)
  const bound = await h.api('POST', 'topic-binding', { triggerId: root.id, allowedActors: [MEMBER, 'ou_guest'] }, projectId)
  expect(bound).toMatchObject({ status: 200 })
  const event = (id: string, text: string, overrides = {}) => native(id, text, { root_id: 'om_600', ...overrides })
  const at = String(Date.now())
  const feedback = event('601', maintenanceText, { create_time: at }), otherTopic = event('602', maintenanceText, { root_id: 'om_900' }),
    forwarded = event('603', maintenanceText, { message_type: 'merge_forward' }),
    quoted = event('604', `> ${maintenanceText}`), guest = event('605', maintenanceText, { sender_id: 'ou_guest' }),
    joined = event('606', maintenanceText, { message_type: 'system' }), nestedQuote = event('608', maintenanceText, { parent_id: 'om_599' }),
    rootQuote = event('609', maintenanceText, { reply_to: 'om_600' })
  for (const denied of [otherTopic, forwarded, quoted, guest, joined, nestedQuote, rootQuote]) {
    await source().receive(denied)
    await expect(decideMaintenance(maintenanceVerdict(), denied.id)).rejects.toThrow()
  }
  const topic = source().feishuTopic!
  const target = topic.target()!
  // On a later loop the normal cursor no longer covers this incomplete real-time message.
  const partial = native('601', maintenanceText, { create_time: at, message_type: undefined, thread_id: 'omt_bound' })
  expect(await source().receive(partial)).toBe('filtered')
  const lark = vi.spyOn(Commands.prototype, 'lark')
    .mockResolvedValueOnce({ items: [{ message_id: 'om_600', chat_id: target.chatId, thread_id: 'omt_bound' }] })
    .mockResolvedValueOnce({ items: [{ message_id: 'om_601', chat_id: target.chatId, thread_id: 'omt_bound', create_time: at,
      msg_type: 'text', sender: { id: MEMBER, sender_type: 'user' }, body: { content: JSON.stringify({ text: maintenanceText }) } }] })
  const laterCursor = new Date(Number(at) + 60_000).toISOString()
  await expect(pollBoundTopic(source(), target, new AbortController().signal, laterCursor, laterCursor)).resolves.toBe(true)
  lark.mockRestore()
  expect(await source().receive(feedback)).toBe('duplicate')
  await h.idleRelay()
  expect(maintenanceCandidates()).toEqual([expect.objectContaining({ event_id: feedback.id })])
  const { intentEvidence, ruleAssessments } = maintenanceVerdict()
  const checked = { kind: 'checked', reason: 'Label checked read-only; no write requested.', intentEvidence, ruleAssessments }
  await expect(decideMaintenance({ ...checked, ruleAssessments: ruleAssessments.map(rule => ({ ...rule, matched: false })) }, feedback.id))
    .rejects.toThrow(/matched rule/i)
  expect(await decideMaintenance(checked, feedback.id)).toMatchObject({ status: 'checked' })
  expect(await read('tickets')).toMatchObject({ items: [expect.objectContaining({ state: 'merged' })] })
  const revoked = event('607', maintenanceText)
  await source().receive(revoked)
  expect(await h.api('POST', 'topic-binding/unbind', undefined, projectId)).toMatchObject({ status: 200 })
  await expect(decideMaintenance(maintenanceVerdict(), revoked.id)).rejects.toThrow(/authority|authoriz/i)
  expect(await read(`maintenance/${revoked.id}`)).toMatchObject({ status: 'withdrawn' })
  expect(await read('maintenance')).toMatchObject({ items: [] })
  const dm = (id: string, text: string, overrides = {}) => native(id, text, { chat_id: 'oc_private', chat_type: 'p2p', ...overrides })
  const dmRoot = dm('610', 'Private coordination')
  await source().receive(dmRoot)
  expect(await h.api('POST', 'topic-binding', { triggerId: dmRoot.id, allowedActors: [MEMBER] }, projectId)).toMatchObject({ status: 200 })
  const nativeQuote = dm('611', maintenanceText, { root_id: 'om_610', reply_to: 'om_610' })
  await source().receive(nativeQuote)
  await expect(decideMaintenance(maintenanceVerdict(), nativeQuote.id)).rejects.toThrow(/authorization/i)
  const freshPrivate = dm('612', maintenanceText)
  await source().receive(freshPrivate)
  expect(await decideMaintenance(checked, freshPrivate.id)).toMatchObject({ status: 'checked' })
}

/** Keep hosting responses tied to the specific revisions explicitly published by the test. */
function actionsHost(beforeRuns?: (sha: string) => Promise<void>) {
  const runs = new Map<string, { id: number; sha: string; base?: string; branch?: string; artifact?: string; detachPull?: boolean; conclusion?: 'success' | 'failure' }>()
  let pull: Pull | undefined
  const number = 29
  let discoveryAvailable = true
  let runId = 20
  const repo = { full_name: slug }
  const url = `https://github.com/${slug}`
  const pullResponse = ({ sha, base, branch, closed }: Pull) => ({ number,
    state: closed ? 'closed' : 'open', merged: false, merge_commit_sha: null,
    html_url: `${url}/pull/${number}`, user: { login: 'agent-bot' },
    head: { sha, ref: branch, repo }, base: { sha: base, ref: 'main', repo } })
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async ([method, path]) => {
    if (method !== 'api' || !path) throw new Error(`Unexpected hosting command: ${method} ${path}`)
    if (path === 'user') return { login: 'agent-bot' }
    if (path === `repos/${slug}`) return { default_branch: 'main', permissions: { push: true } }
    if (path.startsWith(`repos/${slug}/pulls?`)) {
      if (!discoveryAvailable) throw new Error('PR discovery unavailable')
      return []
    }
    if (path === `repos/${slug}/pulls/${number}` && pull) return pullResponse(pull)
    const query = new URL(`/${path}`, 'https://github.com')
    if (query.pathname === `/repos/${slug}/actions/runs`) {
      const sha = query.searchParams.get('head_sha') ?? ''
      if (beforeRuns) await beforeRuns(sha)
      const run = runs.get(sha)
      const workflow_runs = run ? [{ id: run.id, workflow_id: 4, run_number: run.id, head_sha: run.sha, run_attempt: 1,
        status: 'completed', conclusion: run.conclusion ?? 'success', html_url: `${url}/actions/runs/${run.id}`, event: run.base ? 'pull_request' : 'push',
        head_branch: run.branch,
        pull_requests: run.base && !run.detachPull ? [{ number, head: { sha: run.sha }, base: { sha: run.base } }] : [] }] : []
      return { total_count: workflow_runs.length, workflow_runs }
    }
    for (const run of runs.values()) {
      const pathPrefix = `repos/${slug}/actions/runs/${run.id}`
      if (path.startsWith(`${pathPrefix}/jobs?`) || path.startsWith(`${pathPrefix}/attempts/1/jobs?`)) {
        return { total_count: 1, jobs: [{ id: run.id + 100, run_id: run.id, run_attempt: 1, head_sha: run.sha,
          name: 'build', status: 'completed', conclusion: 'success', html_url: `${url}/actions/runs/${run.id}/job/${run.id + 100}` }] }
      }
      if (path.startsWith(`${pathPrefix}/artifacts?`)) {
        if (!run.artifact) return { total_count: 0, artifacts: [] }
        const id = run.id + 200
        return { total_count: 1, artifacts: [{ id, name: run.artifact, archive_download_url: `${url}/actions/artifacts/${id}/zip`,
          expired: false, workflow_run: { id: run.id, head_sha: run.sha } }] }
      }
    }
    throw new Error(`Unexpected hosting request: ${path}`)
  })
  return { number, publish: (sha: string, base?: string, branch?: string, artifact?: string) => runs.set(sha, { id: ++runId, sha, base, branch, artifact }),
    withdraw: (sha: string) => runs.delete(sha),
    respondWithRun: (requestedSha: string, oldSha: string) => {
      const run = runs.get(oldSha)
      if (!run) throw new Error(`No Actions run published for ${oldSha}`)
      runs.set(requestedSha, run)
    },
    saveRun(sha: string) {
      const run = runs.get(sha)
      if (!run) throw new Error(`No Actions run published for ${sha}`)
      return () => { runs.set(sha, run) }
    },
    detachPull: (sha: string, conclusion: 'success' | 'failure' = 'success') => {
      const run = runs.get(sha)
      if (!run?.base) throw new Error(`No Actions PR run published for ${sha}`)
      runs.set(sha, { ...run, detachPull: true, conclusion })
    },
    stopDiscovery: () => { discoveryAvailable = false },
    setPull: (value: Pull) => { pull = value; return pullResponse(value) } }
}

it.each<[name: string, scenario: {
  release: 'not-authorized' | 'authorized'; dispatchFailure: 'lost-response' | 'forbidden'
  controlledRelease?: boolean; pauseOnRefusal?: boolean; rerunDuringDownload?: boolean
  advanceTargetDuringFinalRunLookup?: boolean; rerunDuringFinalTargetRead?: boolean; loseArtifactBeforeRelay?: boolean
}]>([
  ['artifact-only', { release: 'not-authorized', dispatchFailure: 'lost-response' }],
  ['inspection-repair', { release: 'not-authorized', dispatchFailure: 'lost-response' }],
  ['authorized-release-unverified', { release: 'authorized', dispatchFailure: 'lost-response' }],
  ['verified-release', { release: 'authorized', dispatchFailure: 'lost-response', controlledRelease: true }],
  ['dispatch-refused', { release: 'not-authorized', dispatchFailure: 'forbidden', pauseOnRefusal: true }],
  ['rerun-during-download', { release: 'not-authorized', dispatchFailure: 'lost-response', rerunDuringDownload: true }],
  ['target-advanced-during-run-lookup', { release: 'not-authorized', dispatchFailure: 'lost-response', advanceTargetDuringFinalRunLookup: true }],
  ['rerun-during-target-read', { release: 'not-authorized', dispatchFailure: 'lost-response', rerunDuringFinalTargetRead: true }],
  ['artifact-lost-before-relay', { release: 'not-authorized', dispatchFailure: 'lost-response', loseArtifactBeforeRelay: true }],
])('verifies the integrated package: %s',
  async (_scenario, { release, dispatchFailure, controlledRelease, pauseOnRefusal, rerunDuringDownload, advanceTargetDuringFinalRunLookup,
    rerunDuringFinalTargetRead, loseArtifactBeforeRelay }) => {
  await h.stop()
  const verification = { workflowId: '44', identityJob: 'integration-identity',
    jobs: ['integration-identity', 'windows', 'check', 'integration-bundle'], artifactName: 'plugin-bundle',
    configuration: 'plugin-check-v1', environment: 'github-hosted-node22-pnpm11-v1' }
  const mounted = await startManagedProject({ withFeishu: !!controlledRelease, machine: project => ({ planVerification: [{ projectId: project.id, ...verification }],
    ...(controlledRelease ? { planRelease: [{ projectId: project.id, ...sandboxTarget, executable: process.execPath, args: [releaseFixture],
      credentialId: 'sandbox-deploy', credentialProviderUrl: 'https://vault.example.test/sandbox' }] } : {}) }) })
  h = mounted.host
  expect(await read('project/stage')).toEqual({ stage: 1 })
  if (controlledRelease) {
    const spawn = h.subprocess.spawn.getMockImplementation()!
    h.subprocess.spawn.mockImplementation(spec => {
      const [executable, entry, ...args] = spec.argv
      if (entry !== releaseFixture) return spawn(spec)
      const stdin = spec.stdio?.stdin
      if (executable !== process.execPath || typeof stdin !== 'object') throw new Error('Invalid release fixture invocation')
      const result = spawnSync(executable, [entry, ...args], { cwd: spec.cwd, input: stdin.data, encoding: 'utf8', timeout: 10_000,
        env: { SystemRoot: process.env.SystemRoot }, windowsHide: true })
      if (result.error || result.status === null) throw result.error ?? new Error('Release fixture did not exit')
      return { done: Promise.resolve({ exitCode: result.status, signal: null }), waitForExit: async () => true,
        collected: { stdout: { readFrom: () => ({ text: result.stdout, nextOffset: Buffer.byteLength(result.stdout), lossy: false }) },
          stderr: { readFrom: () => ({ text: result.stderr, nextOffset: Buffer.byteLength(result.stderr), lossy: false }) } } }
    })
  }
  const { repository, git, base, remote, tip, runGit } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const actionRuns = new Map<string, { id: number; sha: string; branch: string; context: string }>()
  let latestAttempt = 1
  let artifactDownloadStarted = false, targetAdvanced = false
  let finalRunObserved = false, downloadUnavailable = false
  const advanceTarget = () => {
    git('-C', repository, 'fetch', '--no-tags', remote, targetRef)
    git('-C', repository, 'checkout', '--detach', 'FETCH_HEAD')
    write(repository, 'after-validation.txt', 'The target advanced during the final Actions read.\n')
    commit(repository, 'Advance the target during final Actions read')
    git('-C', repository, 'push', remote, `HEAD:${targetRef}`)
    targetAdvanced = true
  }
  const github = vi.spyOn(Commands.prototype, 'gh')
  const githubFallback = github.getMockImplementation()!
  github.mockImplementation(async function (this: Commands, args) {
    const [method, endpoint] = args
    if (method !== 'api' || !endpoint) return githubFallback.call(this, args)
    const path = new URL(`/${endpoint}`, 'https://github.com')
    if (path.pathname === `/repos/${slug}/actions/workflows/44/runs`) {
      const runs = [...actionRuns.values()].filter(run => run.sha === path.searchParams.get('head_sha') &&
        run.branch === path.searchParams.get('branch'))
      if (advanceTargetDuringFinalRunLookup && artifactDownloadStarted && !targetAdvanced) advanceTarget()
      if (artifactDownloadStarted) finalRunObserved = true
      return { total_count: runs.length, workflow_runs: runs.map(run => ({ id: run.id, workflow_id: 44, run_number: run.id,
        run_attempt: latestAttempt, head_sha: run.sha, head_branch: run.branch, event: 'workflow_dispatch',
        display_title: `dsh-plan-verification:${run.context}`, status: 'completed', conclusion: 'success' })) }
    }
    const jobs = path.pathname.match(new RegExp(`/actions/runs/(\\d+)/attempts/(\\d+)/jobs$`))
    if (jobs) {
      const run = [...actionRuns.values()].find(value => value.id === Number(jobs[1]))
      if (run) return { total_count: verification.jobs.length, jobs: verification.jobs.map((name, index) => ({ id: run.id * 10 + index,
        run_id: run.id, run_attempt: Number(jobs[2]), head_sha: run.sha, name, status: 'completed', conclusion: 'success' })) }
    }
    const artifacts = path.pathname.match(new RegExp(`/actions/runs/(\\d+)/artifacts$`))
    if (artifacts) {
      const run = [...actionRuns.values()].find(value => value.id === Number(artifacts[1]))
      if (run) return { total_count: 1, artifacts: [{ id: run.id * 100, name: `${verification.artifactName}-${run.sha}-${latestAttempt}`,
        expired: false, size_in_bytes: 1200, workflow_run: { id: run.id, head_sha: run.sha } }] }
    }
    return githubFallback.call(this, args)
  })
  let loseDispatchReceipt = dispatchFailure === 'lost-response', rejectDispatch = dispatchFailure === 'forbidden'
  let dispatches = 0
  const command = vi.spyOn(Commands.prototype, 'run')
  const commandFallback = command.getMockImplementation()!
  command.mockImplementation(async function (this: Commands, program, args, cwd, input) {
    if (args[0] === 'run' && args[1] === 'download') {
      if (downloadUnavailable) throw new CliError('The fixture artifact is no longer downloadable', 404)
      const runId = Number(args[2]), attempt = latestAttempt, artifactName = args[args.indexOf('--name') + 1]!
      const destination = args[args.indexOf('--dir') + 1]!, run = [...actionRuns.values()].find(value => value.id === runId)!
      const packageName = 'dsh-superagent-0.1.0.tgz', bytes = Buffer.from(`${run.sha}-${attempt}`)
      mkdirSync(destination, { recursive: true })
      writeFileSync(join(destination, packageName), bytes)
      writeFileSync(join(destination, 'dsh-artifact.json'), JSON.stringify({ repository: slug, ref: targetRef, sha: run.sha,
        context: run.context, configuration: verification.configuration, environment: verification.environment,
        runId, attempt, fileName: packageName, contentType: 'application/gzip', sha256: createHash('sha256').update(bytes).digest('hex') }))
      if (rerunDuringDownload && attempt === 1) latestAttempt = 2
      artifactDownloadStarted = true
      expect(artifactName).toBe(`${verification.artifactName}-${run.sha}-${attempt}`)
      return ''
    }
    if (args[0] === 'api' && args[1] === `repos/${slug}/actions/workflows/44/dispatches`) {
      const field = (name: string) => args.find(value => value.startsWith(`inputs[${name}]=`))?.split('=')[1]
      const sha = field('dsh_commit')!, context = field('dsh_context')!, branch = args[args.indexOf('-f') + 1]!.slice('ref='.length)
      const runId = 900 + ++dispatches
      if (rejectDispatch) {
        rejectDispatch = false
        if (pauseOnRefusal) await h.runtime.settings.pause(true, 'panel')
        throw new CliError('GitHub denied workflow dispatch', 403)
      }
      actionRuns.set(context, { id: runId, sha, branch, context })
      if (loseDispatchReceipt) { loseDispatchReceipt = false; throw new Error('Dispatch response was lost') }
      return JSON.stringify({ workflow_run_id: runId })
    }
    return commandFallback.call(this, program, args, cwd, input)
  })
  const localGit = vi.spyOn(Commands.prototype, 'git')
  localGit.mockImplementation(async function (this: Commands, args, cwd) {
    if (rerunDuringFinalTargetRead && finalRunObserved && latestAttempt === 1 && args.includes(canonicalUrl) && args.includes('fetch')) latestAttempt = 2
    return runGit(this, args, cwd)
  })

  const { id, worker } = await registerSingleIntegrationPlan(release, controlledRelease ? sandboxTarget : productionTarget)
  formatLabel(worker.directory, 'value.trim()', 'Trim surrounding whitespace')
  const candidate = commit(worker.directory, 'Trim display labels')
  const branch = git('-C', worker.directory, 'branch', '--show-current')
  await recordEvidence(worker, id, base, candidate, '1', 'ALERT')
  ci.publish(candidate, undefined, branch)
  await h.runTool(worker.session, 'orchestrator_report', { state: 'ready', summary: 'The checked candidate is ready.' })
  const candidateEvidence = await delivery(worker.ticketId)
  expect(candidateEvidence).toMatchObject({ base, candidate, ready: true, ci_status: 'passed' })
  await expect(h.runTool(worker.session, 'orchestrator_read', { resource: `plan/${id}/delivery` }))
    .rejects.toThrow('This resource belongs to the main Session')

  const intent = await queue(worker.ticketId, candidate)
  await h.runtime.idle()
  const integration = tip()
  const closedTicket = await read(`ticket/${worker.ticketId}`), mainlinePage = await read(`ticket/${worker.ticketId}/mainline`)
  expect({ ticketState: closedTicket.state, mainline: mainlinePage.items, tip: integration, intent },
    JSON.stringify({ ticketState: closedTicket.state, mainline: mainlinePage.items, tip: integration, intent }))
    .toMatchObject({ ticketState: 'merged', mainline: [expect.objectContaining({ status: 'verified' })] })
  expect(intent).toMatchObject({ candidate, base, status: 'queued' })
  const beforeRecovery = await read(`plan/${id}/delivery`)
  expect(beforeRecovery).toMatchObject({ status: 'blocked',
    reason: dispatchFailure === 'forbidden' ? 'actions_unavailable' : 'dispatch_unconfirmed', version: { sha: integration } })
  expect(await read('project/stage')).toEqual({ stage: 1 })
  if (!pauseOnRefusal) await expect(decideMaintenance(maintenanceVerdict(), '0'.repeat(32))).rejects.toThrow(/fully delivered/i)
  expect(dispatches).toBe(1)
  if (dispatchFailure === 'forbidden') {
    const refusedContext = z.object({ version: z.object({ context: z.string() }) }).parse(beforeRecovery).version.context
    expect(h.runtime.store.get(KV.plans.integrationDispatch(refusedContext))).toBeUndefined()
    await h.runtime.settings.pause(false, 'panel')
  }
  if (loseArtifactBeforeRelay) h.controller.resolveAgent.mockImplementation(async sessionId => {
    const view = h.runtime.store.get(KV.plans.integration(id))
    if (sessionId === h.runtime.masterId && !downloadUnavailable && view?.status === 'delivered') {
      const file = await openPlanArtifact(h.runtime.machine.stateDir, id, view)
      if (!file) throw new Error('The fixture had no retained artifact before relay')
      downloadUnavailable = true
      rmSync(file.path)
    }
    return h.resolveDefault(sessionId)
  })

  await h.restart()
  await h.runtime.idle()
  const initial = await read(`plan/${id}/delivery`)
  const initialView = z.object({ version: z.object({ context: z.string() }) }).parse(initial)
  expect(h.runtime.store.get(KV.plans.integrationDispatch(initialView.version.context))).toBe(true)
  if (advanceTargetDuringFinalRunLookup) {
    expect(await read(`plan/${id}/delivery`)).toMatchObject({ status: 'blocked', reason: 'target_changed', version: { sha: integration } })
    expect(dispatches).toBe(1)
    expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toEqual([])
    return
  }
  if (loseArtifactBeforeRelay) {
    expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toEqual([])
    expect(initial).toMatchObject({ status: 'blocked', reason: 'artifact_unavailable' })
    expect(downloadUnavailable).toBe(true)
    h.controller.resolveAgent.mockImplementation(h.resolveDefault)
    downloadUnavailable = false
    await h.restart()
    await h.runtime.idle()
  }
  if (controlledRelease) {
    expect(initial).toMatchObject({ status: 'releasing', reason: 'release_dispatch_unconfirmed', release: sandboxTarget })
    expect(readFileSync(join(h.runtime.machine.stateDir, 'deployed-label-service.tgz'), 'utf8')).toBe(`${integration}-1`)
    expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toEqual([])
    expect(await read('project/stage')).toEqual({ stage: 1 })
    await h.restart()
    await h.runtime.idle()
  }
  const attempts = rerunDuringDownload || rerunDuringFinalTargetRead ? 2 : 1
  const resource = await read(`plan/${id}/delivery`), packageBytes = Buffer.from(`${integration}-${attempts}`)
  const artifactSha = createHash('sha256').update(packageBytes).digest('hex')
  expect(resource).toMatchObject({ planId: id, status: controlledRelease ? 'released' : release === 'authorized' ? 'release-blocked' : 'delivered',
    ...(controlledRelease ? { release: sandboxTarget, deployment: { id: expect.any(String), sha: integration, sha256: artifactSha },
      verification: { status: 'passed', sha: integration, sha256: artifactSha } }
      : release === 'authorized' ? { reason: 'release_unconfigured', release: productionTarget } : {}),
    version: { repository: slug, ref: targetRef, sha: integration, context: expect.stringMatching(/^[a-f0-9]{64}$/),
      configuration: verification.configuration, environment: verification.environment },
    run: { id: expect.any(Number), attempt: attempts },
    artifact: { id: expect.any(Number), name: `plugin-bundle-${integration}-${attempts}`, url: expect.stringContaining('/actions/runs/'),
      fileName: 'dsh-superagent-0.1.0.tgz', contentType: 'application/gzip', size: packageBytes.length,
      sha256: artifactSha },
    verifiedAt: expect.any(String) })
  expect(dispatches).toBe(dispatchFailure === 'forbidden' ? 2 : 1)
  const relays = h.jsonRelays(h.runtime.masterId, 'plan-delivered')
  if (release === 'authorized' && !controlledRelease) expect(relays).toEqual([])
  else expect(relays).toEqual([expect.objectContaining({ planId: id, version: expect.objectContaining({ sha: integration }),
    verification: expect.stringContaining('/actions/runs/'), artifact: expect.objectContaining({ url: expect.stringContaining('/artifacts/') }),
    harness: expect.stringContaining(`superagentTicket=${worker.ticketId}`), read: `plan/${id}/delivery` })])
  if (controlledRelease) {
    const receipt = z.object({ deployment: z.object({ id: z.string() }), verification: z.object({ deploymentId: z.string() }) }).parse(resource)
    expect(receipt.verification.deploymentId).toBe(receipt.deployment.id)
    expect(relays[0]).toMatchObject({ release: sandboxTarget, deployment: resource.deployment, environmentVerification: resource.verification })
  }
  expect(await h.api('GET', `plans/${id}/delivery`, undefined, mounted.project.id)).toMatchObject({ status: 200, body: resource })
  if (loseArtifactBeforeRelay) {
    const view = h.runtime.store.get(KV.plans.integration(id))!
    if (!('artifact' in view)) throw new Error('The Plan integration artifact was not retained')
    const file = await openPlanArtifact(h.runtime.machine.stateDir, id, view)
    if (!file) throw new Error('The fixture had no repaired artifact')
    h.step(h.runtime.masterId)
    const runSlot = dirname(file.path)
    rmSync(runSlot, { recursive: true })
    writeFileSync(runSlot, 'not a directory')
    await h.restart()
    await h.runtime.idle()
    expect(await read(`plan/${id}/delivery`)).toMatchObject({ status: 'delivered', version: { sha: integration } })
    expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toHaveLength(1)
    return
  }

  await h.restart()
  await h.runtime.idle()
  expect(await read(`plan/${id}/delivery`)).toEqual(resource)
  expect(dispatches).toBe(dispatchFailure === 'forbidden' ? 2 : 1)
  expect(h.jsonRelays(h.runtime.masterId, 'plan-delivered')).toHaveLength(release === 'authorized' && !controlledRelease ? 0 : 1)
  const stageTwo = release === 'not-authorized' || controlledRelease
  expect(await read('project/stage')).toMatchObject(stageTwo ? { stage: 2, deliveredPlan: id } : { stage: 1 })
  await h.runtime.pump()
  expect(maintenanceCandidates()).toEqual([])
  if (_scenario === 'artifact-only' || _scenario === 'inspection-repair') {
    const repair = _scenario === 'inspection-repair', project = mounted.project.id
    if (repair) {
      git('fetch', '--no-tags', remote, targetRef)
      git('merge', '--ff-only', 'FETCH_HEAD')
    }
    const path = repair ? labelFile : 'shared.txt'
    const config = async (idleInspection: object | null) => {
      const { value, revision } = JSON.parse(String((await read('settings/executor')).text))
      expect(await h.api('PUT', 'settings/executor', { value: { ...value, idleInspection }, revision }, project)).toMatchObject({ status: 200 })
    }
    const main = git('rev-parse', targetRef), originalText = git('show', `${main}:${path}`)
    let inspectionSession: string
    let todoId: string
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const now = Date.now()
      await config({ scope: path, intervalSeconds: 5, maxTokens: 1000 })
      vi.setSystemTime(now + 5000)
      await h.runtime.pump(); await h.runtime.idle()
      const { lastRun } = z.object({ lastRun: z.object({ sessionId: z.string(), commit: z.literal(main) }) }).parse(await read('project/inspection'))
      inspectionSession = lastRun.sessionId
      h.record(inspectionSession, [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [] },
        stream: [], usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } } }])
      await h.modelTool(inspectionSession, 'orchestrator_inspection_read', { path })
      await h.modelTool(inspectionSession, 'orchestrator_inspection_finish', { findings: [{ path, evidence: originalText, summary: 'Normalize label casing.' }] })
      const finding = await read('project/inspection')
      expect(finding).toMatchObject({ lastRun: { status: 'completed' }, items: [{ path }] })
      todoId = z.object({ items: z.array(z.object({ id: z.string() })).length(1) }).parse(finding).items[0]!.id
    } finally { vi.useRealTimers() }
    expect([git('rev-parse', targetRef), tip(), git('show', `${main}:${path}`)]).toEqual([main, integration, originalText])
    expect(await read(`plan/${id}/delivery`)).toEqual(resource)
    expect((await read(`ticket/${worker.ticketId}`)).state).toBe('merged')
    await config(null)

    if (repair) {
      expect(await read('tickets')).toMatchObject({ items: [{ ticket_id: worker.ticketId }] })
      const approval = { path, sessionId: inspectionSession, role: 'backend', goal: 'Lowercase trimmed labels',
        supportingPaths: [routeDoc, contractDoc],
        check: { seam: 'label()', observable: 'A mixed-case padded label returns lowercase text without surrounding spaces' } }
      const approve = () => h.api('POST', `project/inspection/${todoId}/repair`, approval, project)
      const approved = await approve()
      expect(approved).toMatchObject({ status: 200, body: { reused: false } })
      const repairId = z.string().parse(approved.body.planId)
      expect(repairId).not.toBe(id)
      await h.idleRelay()
      expect(h.jsonRelays(h.runtime.masterId, 'inspection-repair-approved')).toMatchObject([{ planId: repairId }])
      const { claim } = await hub('orchestrator_plan_dispatch', { planId: repairId, nodeId: 'repair' })
      await h.runtime.idle()
      const identity = claimIdentity.parse(claim), { session, ticketId } = identity
      const child = { ...identity, directory: z.string().parse((await read(`ticket/${ticketId}`)).directory) }
      expect(ticketId).not.toBe(worker.ticketId)
      expect(child.directory).not.toBe(worker.directory)
      expect(git('-C', child.directory, 'rev-parse', 'HEAD')).toBe(integration)
      expect(await h.runTool(session, 'orchestrator_read', { resource: `ticket/${ticketId}/plan-scope` }))
        .toMatchObject({ authorizedScope: path, authorizedSupportingPaths: [routeDoc, contractDoc], testInterfaces: [{ seam: 'label()' }] })
      await expect(h.modelTool(inspectionSession, 'orchestrator_inspection_read', { path })).rejects.toThrow()
      h.record(session, [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [] },
        stream: [], usage: { inputTokens: 13, outputTokens: 7, totalTokens: 20 } } }])
      expect(await read(`plan/${repairId}/meter`)).toMatchObject({ total: { reported_total_tokens: 20 }, shared: { reported_total_tokens: 10 } })
      expect(await read('project/meter')).toMatchObject({ total: { reported_total_tokens: 30 }, sessions: expect.arrayContaining([
        expect.objectContaining({ session_id: inspectionSession, roles: ['inspection'], ticket_id: null, plan_id: null }),
        expect.objectContaining({ session_id: session, roles: ['implementation'], ticket_id: ticketId, plan_id: repairId }),
      ]) })

      formatLabel(child.directory, 'value.trim().toLowerCase()', 'Trim and lowercase labels')
      write(child.directory, routeDoc, '# Labels\n\n[Contract](missing-contract.md)\n')
      write(child.directory, 'docs/unapproved.txt', 'A sibling of the approved paths is not itself approved.\n')
      const outside = commit(child.directory, 'Try to change an unapproved path')
      await expect(queue(ticketId, outside)).rejects.toThrow(/inspection_repair_scope/)
      expect(tip()).toBe(integration)
      rmSync(join(child.directory, 'docs', 'unapproved.txt'))
      git('-C', child.directory, 'add', '-u')
      git('-C', child.directory, 'commit', '--amend', '--no-edit')
      const before = git('-C', child.directory, 'rev-parse', 'HEAD')
      await expect(queue(ticketId, before)).rejects.toThrow(/dual-review/)
      expect(await delivery(ticketId)).toMatchObject({ ready: false,
        missing: expect.arrayContaining(['dual-review', 'acceptance', 'docs', 'tests', 'required_ci']) })
      await reviewAndTest(child, repairId, integration, before, 'alert')
      const broken = await inspectDocs(child, before)
      expect(broken).toMatchObject({ structure: 'issues' })
      await retro(child, before, { kind: 'first-retro', findings: [{ id: 'broken-doc-link', category: 'standard',
        summary: 'The label contract link is broken.', affects: ['docs'], evidence: [broken.read] }] })
      await expect(queue(ticketId, before)).rejects.toThrow(/repair:broken-doc-link/)
      expect(tip()).toBe(integration)

      formatLabel(child.directory, 'value.trim().toLowerCase()', 'Trim and lowercase labels')
      const fixed = commit(child.directory, 'Restore the Doc Tree link')
      await retro(child, fixed, { kind: 'repair', fixes: [{ id: 'broken-doc-link', evidence: [`${fixed}:${routeDoc}`] }] })
      const passing = await reviewAndTest(child, repairId, integration, fixed, 'alert')
      await expect(inspectDocs(child, fixed)).resolves.toMatchObject({ structure: 'checked', issues: [] })
      await accept(child, fixed, '1', passing)
      ci.publish(fixed, undefined, git('-C', child.directory, 'branch', '--show-current'))
      await expect(queue(ticketId, fixed)).rejects.toThrow(/final-retro/)
      await retro(child, fixed, { kind: 'final-retro', findings: [] })
      await h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'The lowercase label passes its checks.' })
      const repairIntent = await queue(ticketId, fixed)
      await h.runtime.idle()
      const repaired = tip()
      expect(repaired).not.toBe(integration)
      await delivered(repairId, 'repair', child, repairIntent, integration, fixed, repaired)
      expect(await read(`plan/${repairId}/delivery`)).toMatchObject({ status: 'delivered', version: { sha: repaired } })
      expect(await read(`plan/${id}/delivery`)).toEqual(resource)
      expect(await read('project/stage')).toMatchObject({ deliveredPlan: id })
      expect(await approve()).toMatchObject({ status: 200, body: { planId: repairId, reused: true } })
      expect(await h.api('POST', `project/inspection/${todoId}/repair`, { ...approval, supportingPaths: [routeDoc] }, project))
        .toMatchObject({ status: 409, body: { code: 'inspectionRepairConflict' } })
    }
  }
  if (controlledRelease) await exerciseBoundMaintenance(mounted.project.id)
  else if (_scenario !== 'inspection-repair' && release === 'not-authorized' && !pauseOnRefusal && !rerunDuringDownload && !rerunDuringFinalTargetRead)
    await exerciseGithubAndHarnessMaintenance(mounted.project.id, id, worker)
}, 180_000)
async function interruptedByRestart(lifetime: AbortSignal): Promise<never> {
  if (!lifetime.aborted) {
    const stopped = Promise.withResolvers<void>()
    lifetime.addEventListener('abort', () => stopped.resolve(), { once: true })
    await stopped.promise
  }
  lifetime.throwIfAborted()
  throw new Error('Unexpected continuation past the interruption')
}
/** Move a real Plan Ticket's durable queue projection into repair without adding a test-only production hook. */
function repairIntent(ticketId: string): MainlineIntent {
  const ticket = h.runtime.store.tickets.get(ticketId)!
  const assignment = ticket.assignments.at(-1)!
  const base = h.localGit!.base.sha
  return { id: `repair-${ticketId}`, ticket_id: ticketId, queued_at: new Date().toISOString(), status: 'repair',
    target: { repository: h.localGit!.repository, slug, ref: targetRef }, base, candidate: base,
    assignment: assignment.id, generation: assignment.writer!.generation, actual: base,
    reason: 'Worker repair request has not succeeded: dispatch failed once' }
}

it('clears a failed durable repair reason after a restart resumes the same repair intent', async () => {
  const { id: planId, workers: { trim: a } } = await registerPlan({ start: ['trim'] })
  const intent = repairIntent(a.ticketId)
  h.runtime.store.set(KV.mainline.ticket(a.ticketId), [intent])
  const calls: { ticketId: string; repairId: string }[] = []
  vi.spyOn(Object.getPrototypeOf(h.runtime.executor), 'requestMainlineRepair').mockImplementation(async function (...args: unknown[]) {
    const [ticketId, repair] = args as [string, MainlineRepair]
    calls.push({ ticketId, repairId: repair.id })
    if (calls.length === 1) throw new Error('dispatch failed once')
  })
  h.runtime.effects.enqueue('mainlineRepair', intent.id, { ticketId: a.ticketId })
  await h.runtime.effects.idle('mainlineRepair')

  const first = await read(`ticket/${a.ticketId}`)
  expect(first.mainline).toMatchObject({ id: intent.id, status: 'repair', reason: 'Worker repair request has not succeeded: dispatch failed once' })
  expect(first.mainline).not.toHaveProperty('verification')
  expect(await read(`plan/${planId}/node/trim`)).not.toHaveProperty('delivery')

  await h.restart()
  const retry = Promise.withResolvers<void>()
  setTimeout(retry.resolve, 2_100)
  await retry.promise
  await h.runtime.effects.idle('mainlineRepair')
  const ticket = await read(`ticket/${a.ticketId}`)
  expect(ticket.mainline).toMatchObject({ id: intent.id, status: 'repair', repair_requested: true })
  expect(ticket.mainline).not.toHaveProperty('reason')
  expect(ticket.mainline).not.toHaveProperty('verification')
  const served = await h.api('GET', `tickets/${a.ticketId}`)
  expect(served.status).toBe(200)
  expect(served.body.mainline).toEqual(ticket.mainline)
  expect(await read(`plan/${planId}/node/trim`)).not.toHaveProperty('delivery')
  expect(calls).toEqual([{ ticketId: a.ticketId, repairId: intent.id }, { ticketId: a.ticketId, repairId: intent.id }])
}, 90_000)

it('does not let a repair callback clear failure state for a different ticket or superseded intent', async () => {
  const { workers: { trim: a, lowercase: b } } = await registerPlan({ start: labelNodes })
  const intent = repairIntent(a.ticketId)
  h.runtime.store.set(KV.mainline.ticket(a.ticketId), [intent])
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const repair = vi.spyOn(h.runtime.executor, 'requestMainlineRepair').mockImplementation(async () => {
    entered.resolve()
    await finish.promise
  })

  h.runtime.effects.enqueue('mainlineRepair', intent.id, { ticketId: b.ticketId })
  await h.runtime.effects.idle('mainlineRepair')
  expect(repair).not.toHaveBeenCalled()

  h.runtime.effects.enqueue('mainlineRepair', intent.id, { ticketId: a.ticketId })
  const idle = h.runtime.effects.idle('mainlineRepair')
  await entered.promise
  const superseding = { ...intent, id: `replacement-${intent.id}` }
  h.runtime.store.set(KV.mainline.ticket(a.ticketId), [intent, superseding])
  finish.resolve()
  await idle

  const ticket = await read(`ticket/${a.ticketId}`)
  expect(repair).toHaveBeenCalledOnce()
  expect(ticket.mainline).toMatchObject({ id: superseding.id, status: 'repair',
    reason: 'Worker repair request has not succeeded: dispatch failed once' })
  expect(ticket.mainline).not.toHaveProperty('repair_requested')
  expect(ticket.mainline).not.toHaveProperty('verification')
})

it('reuses unaffected acceptance after a documentation-only final retro repair', async () => {
  const { git, base } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const { id, workers: { trim: worker }, dispatch } = await registerPlan({ start: ['trim'], checkDependsOn: ['trim'] })
  const { directory, ticketId, session } = worker
  formatLabel(directory, 'value.trim()', 'Trim surrounding whitespace')
  write(directory, contractDoc, '# Public label formatter\n\nTrim surrounding whitespace and lowercase letters.\n')
  const before = commit(directory, 'Trim labels but overstate the contract')
  const test = await reviewAndTest(worker, id, base, before, 'ALERT')
  const docs = await inspectDocs(worker, before)
  expect(docs).toMatchObject({ structure: 'checked' }) // Structure passes even though the contract is wrong.
  await retro(worker, before, { kind: 'first-retro', findings: [] })
  await accept(worker, before, '1', test)
  await retro(worker, before, { kind: 'final-retro', findings: [{ id: 'contract', category: 'standard', affects: ['docs'],
    summary: 'The contract promises lowercase output but the casing is unchanged.', evidence: [docs.read, test] }] })
  expect(await delivery(ticketId)).toMatchObject({ ready: false, missing: expect.arrayContaining(['repair:contract']) })

  write(directory, contractDoc, '# Public label formatter\n\nTrim surrounding whitespace and preserve case.\n')
  const candidate = commit(directory, 'Document the actual label format')
  await retro(worker, candidate, { kind: 'repair', fixes: [{ id: 'contract', evidence: [`${candidate}:${contractDoc}`] }] })
  const review = async (axis: 'standards' | 'spec') => {
    const reviewer = await h.reviewSubagent(session, axis)
    await h.runTool(reviewer, 'orchestrator_review_submit', { candidate, axis, conclusion: 'passed', blockers: [],
      basis: [axis === 'standards' ? contractDoc : `spec/${id}`, test], summary: 'The correction changes the contract text, not the formatter.',
      reuses: ['docs', 'tests', 'acceptance:1'] })
  }
  await review('standards')
  expect(await delivery(ticketId)).toMatchObject({ ready: false, missing: expect.arrayContaining(['dual-review', 'tests', 'acceptance:1']) })
  await review('spec')
  const recheck = await delivery(ticketId)
  expect(recheck).toMatchObject({ candidate, ready: false, missing: expect.arrayContaining(['docs', 'final-retro']) })
  expect(recheck.missing).not.toContain('acceptance:1')
  expect(recheck.missing).not.toContain('tests')

  await expect(inspectDocs(worker, candidate)).resolves.toMatchObject({ candidate, structure: 'checked' })
  await retro(worker, candidate, { kind: 'final-retro', findings: [] })
  expect(await delivery(ticketId)).toMatchObject({ ready: false, missing: ['required_ci'] })
  ci.publish(candidate, undefined, git('-C', directory, 'branch', '--show-current'))
  expect(await delivery(ticketId)).toMatchObject({ ready: true, base, candidate, mainline: { status: 'pending_merge' } })
  expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['trim'] })
}, 90_000)

it('serializes two reviewed Plan candidates, then verifies a conflict repair only with fresh evidence', async () => {
  const { repository, git, base, remote, tip, runGit } = mainlineRepository()
  const firstPush = Promise.withResolvers<void>()
  const releasePush = Promise.withResolvers<void>()
  let pausedPush = false
  const writes: string[][] = []
  let afterPush: (() => void) | undefined
  // Change only the transport destination. All Git inspection, ancestry checks, writes and verification still run real commands.
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (!args.includes(canonicalUrl)) return runGit(this, args, cwd)
    if (args.includes('push')) {
      writes.push(args)
      if (!pausedPush) { pausedPush = true; firstPush.resolve(); await releasePush.promise }
    }
    const result = await runGit(this, args, cwd)
    if (args.includes('push')) afterPush?.()
    return result
  })

  let actionsReads = 0
  const ci = actionsHost(async () => { actionsReads++ })
  await configureCI()
  const { id, workers: { trim: a, lowercase: b }, dispatch } = await registerPlan({ start: labelNodes })
  formatLabel(a.directory, 'value.trim()', 'Trim leading and trailing whitespace')
  const shaA = commit(a.directory, 'Trim display labels')
  formatLabel(b.directory, 'value.toLowerCase()', 'Convert letters to lowercase')
  const shaB = commit(b.directory, 'Lowercase display labels')
  const branchB = git('-C', b.directory, 'branch', '--show-current')
  for (const [worker, sha] of [[a, shaA], [b, shaB]] as const) {
    expect(git('-C', worker.directory, 'rev-parse', `${sha}^`)).toBe(base)
    git('-C', worker.directory, 'push', remote, `HEAD:refs/heads/${git('-C', worker.directory, 'branch', '--show-current')}`)
  }
  await recordEvidence(a, id, base, shaA, '1', 'ALERT')
  const priorTest = await recordEvidence(b, id, base, shaB, '2', '  alert  ')
  const branchA = git('-C', a.directory, 'branch', '--show-current')
  ci.publish(shaA, base, branchA)
  await expect(queue(a.ticketId, shaA)).rejects.toThrow(/required_ci/)
  ci.publish(shaA, undefined, branchA)
  ci.publish(shaB, base)
  ci.setPull({ sha: shaB, base, branch: branchB, closed: false })
  await h.runTool(b.session, 'orchestrator_report', { state: 'ready', pr_number: ci.number, summary: 'delivery-check passed: ready for delivery.' })

  const target = { repository, slug, ref: targetRef }
  const show = async (worker: Worker, mainline: object) => {
    const ticket = await read(`ticket/${worker.ticketId}`)
    expect(ticket).toMatchObject({ mainline })
    const served = await h.api('GET', `tickets/${worker.ticketId}`)
    expect(served.status).toBe(200)
    expect(served.body.mainline).toEqual(ticket.mainline)
    return ticket
  }
  const assertNoReceipt = async () => {
    for (const node of ['trim', 'lowercase']) expect(await read(`plan/${id}/node/${node}`)).not.toHaveProperty('delivery')
    expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['trim', 'lowercase'] })
    expect(combinedAssignments()).toEqual([])
  }
  for (const [worker, candidate] of [[a, shaA], [b, shaB]] as const) {
    expect(await delivery(worker.ticketId)).toMatchObject({ ready: true, base, candidate, ci_status: 'passed', mainline: { status: 'pending_merge' } })
    expect(await delivery(worker.ticketId)).toMatchObject({ formal_delivery: { status: 'blocked', missing: expect.arrayContaining(['mainline_verification']) } })
  }
  await expect(h.runTool(b.session, 'orchestrator_queue_merge', { ticket_id: b.ticketId, candidate: shaB })).rejects.toThrow(/not registered/i)
  await assertNoReceipt()

  await observePull(h.runtime.context(githubKind), ci.setPull({ sha: shaB, base, branch: branchB, closed: true }))
  expect(await delivery(b.ticketId)).toMatchObject({ ready: false, missing: expect.arrayContaining(['required_ci']), mainline: { status: 'pending_merge' } })
  await expect(queue(b.ticketId, shaB)).rejects.toThrow(/required_ci/)
  expect(tip()).toBe(base)
  expect(writes).toHaveLength(0)
  await assertNoReceipt()
  await observePull(h.runtime.context(githubKind), ci.setPull({ sha: shaB, base, branch: branchB, closed: false }))

  const queuedA = await queue(a.ticketId, shaA)
  let queuedB: Record<string, unknown>
  try {
    expect(queuedA).toMatchObject({ status: 'queued', id: expect.any(String), base, candidate: shaA, target })
    // Hold the first external write, not the queue. Both candidates must be admitted before the target moves.
    await Promise.race([firstPush.promise, h.runtime.idle().then(() => { if (!pausedPush) throw new Error('A settled without reaching the Git push') })])
    await show(a, { status: 'applying', id: queuedA.id, base, candidate: shaA, actual: base, target })
    queuedB = await queue(b.ticketId, shaB)
    expect(queuedB).toMatchObject({ status: 'queued', id: expect.any(String), base, candidate: shaB, target })
    await show(b, { status: 'queued', id: queuedB.id, base, candidate: shaB, target })
  } finally {
    releasePush.resolve()
  }

  await h.runtime.idle()
  const verification = { status: 'passed', method: 'integration_on_target', at: expect.any(String) }
  const integratedA = tip()
  expect(git('rev-parse', `${integratedA}^`)).toBe(shaA)
  expect(git('rev-parse', `${integratedA}^{tree}`)).toBe(git('rev-parse', `${shaA}^{tree}`))
  await show(a, { status: 'verified', id: queuedA.id, base, candidate: shaA, actual: integratedA, integration: integratedA, target, verification })
  const closedA = await delivered(id, 'trim', a, queuedA, base, shaA, integratedA)
  expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['lowercase'] })
  expect(await read(`plan/${id}/node/lowercase`)).not.toHaveProperty('delivery')
  expect(combinedAssignments()).toEqual([])
  const repairedTicket = await show(b, { status: 'repair', id: queuedB.id, base, candidate: shaB, actual: integratedA, target })
  expect(repairedTicket.mainline).not.toHaveProperty('verification')
  expect(repairedTicket).toMatchObject({ execution: { base: { sha: integratedA, ref: targetRef } } })
  expect(h.relays(b.session)).toContainEqual(expect.objectContaining({ kind: 'mainline-repair', id: queuedB.id, base: integratedA,
    candidate: shaB, ref: targetRef, instructions: expect.stringContaining(`git merge ${integratedA}`) }))
  const repairInput = await read(`ticket/${b.ticketId}/input/${String(queuedB.id)}`)
  expect(JSON.parse(String(repairInput.text))).toMatchObject({ kind: 'mainline-repair', id: queuedB.id, base: integratedA, candidate: shaB, ref: targetRef })
  expect(git('-C', b.directory, 'rev-parse', 'HEAD')).toBe(shaB)
  expect(tip()).toBe(integratedA)
  expect(writes).toHaveLength(1)
  await expect(queue(b.ticketId, shaB)).rejects.toThrow(/Candidate is not ready to queue/i)

  // The Worker, not the queue, integrates the exact repair base and resolves both real conflicts.
  expect(() => git('-C', b.directory, 'merge', '--no-edit', integratedA)).toThrow()
  expect(git('-C', b.directory, 'diff', '--name-only', '--diff-filter=U').split(/\r?\n/)).toEqual([contractDoc, routeDoc, labelFile])
  formatLabel(b.directory, 'value.trim().toLowerCase()', 'Trim surrounding whitespace and convert letters to lowercase')
  write(b.directory, routeDoc, '# Labels\n\n[Contract](missing-contract.md)\n')
  const broken = commit(b.directory, 'Resolve formatter conflict but leave a broken documentation route')
  expect(git('-C', b.directory, 'show', '-s', '--format=%P', broken)).toBe(`${shaB} ${integratedA}`)
  expect(await delivery(b.ticketId)).toMatchObject({ ready: false, base: integratedA, candidate: broken,
    missing: expect.arrayContaining(['dual-review', 'acceptance', 'docs', 'tests', 'required_ci']) })
  await expect(queue(b.ticketId, broken)).rejects.toThrow(/Candidate is not ready to queue/i)
  await reviewAndTest(b, id, integratedA, broken, 'alert')
  const brokenRoute = await inspectDocs(b, broken)
  expect(brokenRoute).toMatchObject({ candidate: broken, structure: 'issues', issues: expect.arrayContaining([
    expect.objectContaining({ kind: 'broken-link', path: routeDoc, target: 'missing-contract.md' }),
  ]) })
  const finding = 'combined-contract-route'
  await retro(b, broken, { kind: 'first-retro', findings: [{ id: finding, category: 'standard',
    summary: 'The combined formatter contract is unreachable.', evidence: [brokenRoute.read], affects: ['docs'] }] })
  expect(await delivery(b.ticketId)).toMatchObject({ ready: false, missing: expect.arrayContaining(['docs', `repair:${finding}`]) })
  await expect(queue(b.ticketId, broken)).rejects.toThrow(/repair:combined-contract-route/)
  expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['lowercase'] })

  formatLabel(b.directory, 'value.trim().toLowerCase()', 'Trim surrounding whitespace and convert letters to lowercase')
  const fresh = commit(b.directory, 'Restore the route to the combined label contract')
  await retro(b, fresh, { kind: 'repair', fixes: [{ id: finding, evidence: [`https://github.com/${slug}/commit/${fresh}`] }] })

  await recordEvidence(b, id, integratedA, fresh, '2', 'alert', priorTest)
  git('-C', b.directory, 'push', remote, `HEAD:refs/heads/${branchB}`)
  ci.setPull({ sha: fresh, base: integratedA, branch: branchB, closed: false })
  expect(await delivery(b.ticketId)).toMatchObject({ ready: false, ci_status: 'not_passed', missing: ['required_ci'] })
  await expect(queue(b.ticketId, fresh)).rejects.toThrow(/required_ci/)
  ci.publish(fresh, integratedA)
  expect(await delivery(b.ticketId)).toMatchObject({ ready: true, base: integratedA, candidate: fresh, ci_status: 'passed' })
  // The queue admission and final prewrite check see good CI. Lose only this run after the real Git write.
  afterPush = () => { ci.withdraw(fresh) }
  const retried = await queue(b.ticketId, fresh)
  expect(retried).toMatchObject({ status: 'queued', id: expect.any(String), base: integratedA, candidate: fresh, target })
  expect(retried.id).not.toBe(queuedB.id)
  await h.runtime.idle()
  const integratedB = tip()
  expect(git('rev-parse', `${integratedB}^`)).toBe(fresh)
  await show(b, { status: 'verified', id: retried.id, base: integratedA, candidate: fresh, actual: integratedB, integration: integratedB, target, verification })
  expect(writes).toHaveLength(2)
  const assertFormalBlock = async (reason: string, ciSkipped = false) => {
    const page = await read(`ticket/${b.ticketId}/mainline`)
    const latest = z.array(z.looseObject({ id: z.string(), delivery_missing: z.array(z.string()).optional() })).parse(page.items)[0]
    expect(latest).toMatchObject({ id: retried.id, status: 'verified', delivery_missing: expect.arrayContaining([reason]) })
    const check = await delivery(b.ticketId)
    expect(check).toMatchObject({ formal_delivery: { status: 'blocked', missing: expect.arrayContaining([reason]) } })
    if (ciSkipped) {
      expect.soft(latest?.delivery_missing, reason).not.toContain('required_ci')
      expect.soft(check.formal_delivery, reason).toMatchObject({ missing: expect.not.arrayContaining(['required_ci']) })
    }
    expect(await read(`ticket/${b.ticketId}`)).not.toHaveProperty('ended')
    expect(await read(`plan/${id}/node/lowercase`)).not.toHaveProperty('delivery')
    expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['lowercase'] })
    expect(combinedAssignments()).toEqual([])
    expect(writes).toHaveLength(2)
  }
  const recheck = async () => {
    expect(await queue(b.ticketId, fresh)).toMatchObject({ id: retried.id, status: 'verified' })
    await h.runtime.idle()
  }
  await assertFormalBlock('required_ci')
  ci.publish(fresh, integratedA)
  const lose = evidenceLoss(b, fresh, broken)
  for (const [observation, missing] of [
    ['acceptance', 'acceptance:2'], ['standards', 'dual-review:standards'], ['spec', 'dual-review:spec'],
    ['tests', 'tests'], ['docs', 'docs'], ['first-retro', 'first-retro'], ['final-retro', 'final-retro'], ['repair', `repair:${finding}`],
  ] as const) {
    lose(observation)
    const readsBefore = actionsReads
    await recheck()
    expect(actionsReads, `Formal CI queried despite missing ${observation}`).toBe(readsBefore)
    await assertFormalBlock(missing, true)
  }
  lose()
  // Even a previously verified attempt is not enough if an external write removed its integration.
  git('-C', remote, 'update-ref', targetRef, fresh, integratedB)
  await recheck()
  await assertFormalBlock('mainline_verification')
  git('-C', remote, 'update-ref', targetRef, integratedB, fresh)
  await recheck()
  const closedB = await delivered(id, 'lowercase', b, retried, integratedA, fresh, integratedB)
  const c = await claimCombined(id, dispatch)
  await h.restart()
  await h.runtime.idle()
  await show(a, { status: 'verified', id: queuedA.id, candidate: shaA, actual: integratedA, verification })
  await show(b, { status: 'verified', id: retried.id, candidate: fresh, actual: integratedB, verification })
  expect(writes).toHaveLength(2)
  await Promise.all([queue(a.ticketId, shaA), queue(b.ticketId, fresh)])
  expect(await dispatch('combined-check')).toMatchObject({ reused: true, claim: c })
  await h.runtime.idle()
  expect(await delivered(id, 'trim', a, queuedA, base, shaA, integratedA)).toEqual(closedA)
  expect(await delivered(id, 'lowercase', b, retried, integratedA, fresh, integratedB)).toEqual(closedB)
  expect(combinedAssignments()).toEqual([{ ticketId: c.ticketId, session: c.session }])
  expect(writes).toHaveLength(2)
}, 240_000)

/** B is C's last prerequisite. The one authorized push succeeded, but its Actions run disappeared before closure. */
async function verifiedLowercaseWithoutCI(linkExample = false) {
  const { git, base, remote, tip, runGit } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const { id, workers: { lowercase: b }, dispatch } = await registerPlan({ start: ['lowercase'], checkDependsOn: ['lowercase'] })
  formatLabel(b.directory, 'value.toLocaleLowerCase()', 'Convert letters to lowercase')
  if (linkExample) {
    write(b.directory, exampleFile, '{"label":"alert"}\n')
    write(b.directory, contractDoc, `# Public label formatter\n\nConvert letters to lowercase.\n\n[An example](../${exampleFile})\n`)
  }
  const candidate = commit(b.directory, 'Lowercase display labels')
  const branch = git('-C', b.directory, 'branch', '--show-current')
  await recordEvidence(b, id, base, candidate, '2', '  alert  ')
  ci.publish(candidate, undefined, branch)

  const transport: { writes: number; afterFetch?: () => void } = { writes: 0 }
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (!args.includes(canonicalUrl)) return runGit(this, args, cwd)
    if (args.includes('push')) transport.writes++
    const result = await runGit(this, args, cwd)
    if (args.includes('push')) ci.withdraw(candidate)
    if (args.includes('fetch')) transport.afterFetch?.()
    return result
  })
  const intent = await queue(b.ticketId, candidate)
  expect(intent).toMatchObject({ status: 'queued', id: expect.any(String), candidate, base })
  await h.runtime.idle()
  const integration = tip()
  expect(git('rev-parse', `${integration}^`)).toBe(candidate)
  const blocked = async () => {
    expect(await read(`ticket/${b.ticketId}`)).not.toHaveProperty('ended')
    expect(await read(`plan/${id}/node/lowercase`)).not.toHaveProperty('delivery')
    expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['lowercase'] })
    expect(combinedAssignments()).toEqual([])
    expect(transport.writes).toBe(1)
  }
  const formalBlock = async (reason: string | RegExp) => {
    const missing = expect.arrayContaining([typeof reason === 'string' ? reason : expect.stringMatching(reason)])
    expect(await delivery(b.ticketId)).toMatchObject({ formal_delivery: { status: 'blocked', missing },
      mainline: { status: 'verified', id: intent.id, candidate, integration, delivery_missing: missing } })
    await blocked()
  }
  await formalBlock('required_ci')
  ci.publish(candidate, undefined, branch)
  const replay = async () => {
    expect(await queue(b.ticketId, candidate)).toMatchObject({ id: intent.id, status: 'verified' })
    await h.runtime.idle()
    expect(transport.writes).toBe(1)
  }
  return { git, base, remote, tip, ci, id, b, dispatch, branch, candidate, integration, intent, transport, blocked, formalBlock, replay }
}

it('rechecks the Worker checkout after the real target fetch before closing a verified intent', async () => {
  const { git, id, b, dispatch, base, intent, candidate, integration, transport, formalBlock, replay } = await verifiedLowercaseWithoutCI()
  expect(git('-C', b.directory, 'status', '--porcelain')).toBe('')
  // Only the external transport changes the checkout; there is no tool call or SQLite mutation to invalidate the approval.
  transport.afterFetch = () => write(b.directory, labelFile, 'export const label = () => "wrong"\n')
  await replay()
  delete transport.afterFetch
  expect(git('-C', b.directory, 'rev-parse', 'HEAD')).toBe(candidate)
  expect(git('-C', b.directory, 'diff', '--name-only')).toBe(labelFile)
  await formalBlock(/^(clean_worktree|delivery_target_changed)$/)

  git('-C', b.directory, 'restore', '--', labelFile)
  await replay()
  await delivered(id, 'lowercase', b, intent, base, candidate, integration)
  await claimCombined(id, dispatch)
}, 180_000)

it('checks the ticket Doc Tree at the actual descendant and receipts an unrelated advance', async () => {
  await h.stop()
  const { host, project } = await startManagedProject()
  h = host
  const { git, base, remote, tip, id, b, dispatch, candidate, integration, intent, transport, formalBlock, replay } = await verifiedLowercaseWithoutCI(true)
  const upstream = join(h.directory, 'upstream')
  h.localGit!.worktree(upstream, 'upstream', integration)
  const advance = (message: string) => {
    const sha = commit(upstream, message)
    git('-C', upstream, 'push', remote, `HEAD:${targetRef}`)
    expect(tip()).toBe(sha)
    return sha
  }
  // Both bad heads fast-forward the actual integration. Neither changes the verified Worker checkout.
  write(upstream, routeDoc, '# Labels\n\n- [Contract](missing-contract.md)\n')
  advance('Break the navigation route on main')
  await replay()
  await formalBlock('mainline_docs')
  git('-C', upstream, 'restore', '--source', integration, '--', routeDoc)
  git('-C', upstream, 'rm', '--', contractDoc)
  advance('Restore navigation but remove its contract on main')
  await replay()
  await formalBlock('mainline_docs')

  git('-C', upstream, 'restore', '--source', integration, '--staged', '--worktree', '--', contractDoc)
  git('-C', upstream, 'rm', '--', exampleFile)
  const missingExample = advance('Restore the contract but remove its linked example')
  expect(git('diff', '--name-only', integration, missingExample)).toBe(exampleFile)
  await replay()
  await formalBlock('mainline_docs')

  git('-C', upstream, 'restore', '--source', integration, '--staged', '--worktree', '--', exampleFile)
  write(upstream, labelFile, 'export const label = value => value\n')
  const revertedCode = advance('Restore the example but revert the reviewed behavior')
  expect(git('diff', '--name-only', integration, revertedCode)).toBe(labelFile)
  await replay()
  await formalBlock('mainline_candidate_changed')

  git('-C', upstream, 'restore', '--source', integration, '--worktree', '--', labelFile)
  const path = 'release-notes.md', markdown = '# Unrelated release housekeeping\n'
  write(upstream, path, markdown)
  const actual = advance('Restore the contract and add unrelated release notes')
  expect(git('diff', '--name-only', integration, actual)).toBe(path)
  const doc = (query = '', projectId = project.id) => h.api('GET', `doc-tree?path=${path}${query}`, undefined, projectId)
  expect(await doc()).toMatchObject({ status: 404 })
  await replay()
  const closed = await delivered(id, 'lowercase', b, intent, base, candidate, integration, actual)
  const { verifiedAt } = z.object({ verifiedAt: z.string() }).parse(closed.receipt)
  const expectedDoc = { status: 200, body: { path, markdown, source: { kind: 'mainline', ref: targetRef, commit: actual, observedAt: verifiedAt } } }
  const assertDoc = async () => {
    const gitCalls = vi.mocked(Commands.prototype.git).mock.calls
    const before = gitCalls.length
    expect(await doc()).toEqual(expectedDoc)
    expect(gitCalls.slice(before).some(([args]) => args.includes('fetch') || args.includes('push'))).toBe(false)
    expect(git('rev-parse', targetRef)).toBe(base)
  }
  await assertDoc()
  expect(await doc(`&ticketId=${b.ticketId}`)).toMatchObject({ status: 404 })
  expect(await doc('', 'other-project')).toMatchObject({ status: 409 })

  const store = h.runtime.store, attemptKey = KV.mainline.ticket(b.ticketId), nodeKey = KV.plans.node(id, 'lowercase')
  const attempts = store.get(attemptKey)!, node = store.get(nodeKey)!
  expect(attempts).toMatchObject([{ id: intent.id, status: 'verified', actual: integration }])
  const receipt = node.delivery!
  try {
    for (const mismatch of [{ receiptId: 'other-intent' }, { ticketId: 'other-ticket' }]) {
      store.set(nodeKey, { ...node, delivery: { ...receipt, ...mismatch } })
      expect(await doc()).toMatchObject({ status: 404 })
    }
    store.set(nodeKey, { ...node, delivery: { ...receipt, actual: base } })
    expect(await doc()).toMatchObject({ status: 500 })
    store.set(nodeKey, node)
    store.set(attemptKey, attempts.map(attempt => ({ ...attempt, target: { ...attempt.target, repository: upstream } })))
    expect(await doc()).toMatchObject({ status: 404 })
  } finally {
    store.set(nodeKey, node)
    store.set(attemptKey, attempts)
  }

  await h.restart()
  await h.runtime.idle()
  await assertDoc()
  expect(await delivered(id, 'lowercase', b, intent, base, candidate, integration, actual)).toEqual(closed)
  expect(transport.writes).toBe(1)
  await claimCombined(id, dispatch)
}, 180_000)

it('admits a fresh candidate after verified-but-unclosed delivery and requests repair on the actual integration', async () => {
  const { git, base, tip, ci, id, b, dispatch, branch, candidate, integration, intent, transport, blocked } = await verifiedLowercaseWithoutCI()
  formatLabel(b.directory, 'value.toLowerCase()', 'Convert letters to lowercase independently of the host locale')
  const replacement = commit(b.directory, 'Make lowercasing independent of the host locale')
  await recordEvidence(b, id, base, replacement, '2', '  alert  ')
  ci.publish(replacement, undefined, branch)
  expect(await delivery(b.ticketId)).toMatchObject({ ready: true, base, candidate: replacement, ci_status: 'passed' })
  const next = await queue(b.ticketId, replacement)
  expect(next).toMatchObject({ id: expect.any(String), status: 'queued', base, candidate: replacement })
  expect(next.id).not.toBe(intent.id)
  await h.runtime.idle()
  expect(tip()).toBe(integration)
  expect(await read(`ticket/${b.ticketId}`)).toMatchObject({ mainline: { id: next.id, status: 'repair', actual: integration,
    repair_requested: true, candidate: replacement }, execution: { base: { sha: integration, ref: targetRef } } })
  const input = await read(`ticket/${b.ticketId}/input/${String(next.id)}`)
  expect(JSON.parse(String(input.text))).toMatchObject({ kind: 'mainline-repair', id: next.id, base: integration, candidate: replacement, ref: targetRef })
  await blocked()

  git('-C', b.directory, 'merge', '--no-edit', integration)
  const repaired = git('-C', b.directory, 'rev-parse', 'HEAD')
  await recordEvidence(b, id, integration, repaired, '2', '  alert  ')
  ci.publish(repaired, undefined, branch)
  const final = await queue(b.ticketId, repaired)
  expect(final).toMatchObject({ status: 'queued', base: integration, candidate: repaired })
  await h.runtime.idle()
  const actual = tip()
  expect(git('rev-parse', `${actual}^`)).toBe(repaired)
  const closed = await delivered(id, 'lowercase', b, final, integration, repaired, actual)
  await claimCombined(id, dispatch)
  await expect(queue(b.ticketId, candidate)).rejects.toThrow()
  await h.runtime.idle()
  expect(await delivered(id, 'lowercase', b, final, integration, repaired, actual)).toEqual(closed)
  expect(tip()).toBe(actual)
  expect(transport.writes).toBe(2)
}, 240_000)

it('distinguishes a missing formal receipt from exhausted successor quota', async () => {
  await h.stop()
  const { host, project } = await startManagedProject({ withFeishu: false })
  h = host
  const { git, base, tip, runGit } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const { id, workers: { lowercase: b }, dispatch } = await registerPlan({ start: ['lowercase'], checkDependsOn: ['lowercase'] })
  const successor = 'combined-check'
  const setSuccessorBudget = async (tokens: number) => {
    const settings = await h.api('GET', 'settings', undefined, project.id)
    expect(settings.status).toBe(200)
    const { executor } = z.object({ executor: z.object({ revision: z.number(), value: z.record(z.string(), z.unknown()) }) })
      .parse(settings.body.blocks)
    expect(await h.api('PUT', 'settings/executor', { revision: executor.revision, value: { ...executor.value,
      runLimits: { ticketOverrides: [{ planId: id, nodeId: successor, tokens }] },
    } }, project.id)).toMatchObject({ status: 200 })
  }
  const noSuccessor = async () => {
    expect(await read(`plan/${id}/node/${successor}`)).not.toHaveProperty('claim')
    expect([...h.agents.keys()].filter(session => session.startsWith('worker-') && session !== b.session)).toEqual([])
    expect(combinedAssignments()).toEqual([])
  }
  const blocked = async () => {
    expect(await dispatch(successor)).toMatchObject({ status: 'blocked', reused: false, waitingOn: ['lowercase'], limits: { ticketTokens: 0 } })
    expect(await read(`ticket/${b.ticketId}`)).not.toHaveProperty('ended')
    expect(await read(`plan/${id}/node/lowercase`)).not.toHaveProperty('delivery')
    await noSuccessor()
  }
  await setSuccessorBudget(0)
  await blocked()

  formatLabel(b.directory, 'value.toLocaleLowerCase()', 'Convert letters to lowercase')
  const oldCandidate = commit(b.directory, 'Lowercase display labels using the host locale')
  const branch = git('-C', b.directory, 'branch', '--show-current')
  ci.publish(oldCandidate, undefined, branch)
  formatLabel(b.directory, 'value.toLowerCase()', 'Convert letters to lowercase independently of the host locale')
  const candidate = commit(b.directory, 'Make lowercasing independent of the host locale')
  await recordEvidence(b, id, base, candidate, '2', '  alert  ')
  ci.publish(candidate, base, branch, 'candidate-build')
  const evidencePath = `tickets/${b.ticketId}/actions/${candidate}`
  const parkedCheckout = join(h.directory, 'archived-lowercase')
  git('worktree', 'move', b.directory, parkedCheckout)
  try { expect(await h.api('GET', evidencePath, undefined, project.id)).toMatchObject({ status: 404, body: { code: 'unknownTicket' } }) }
  finally { git('worktree', 'move', parkedCheckout, b.directory) }
  ci.setPull({ sha: candidate, base, branch, closed: false })
  await h.runTool(b.session, 'orchestrator_report', { state: 'ready', pr_number: ci.number, summary: 'The reviewed candidate is ready for handoff.' })
  await h.runtime.idle()
  await blocked()

  const originalRun = ci.saveRun(candidate)

  let writes = 0
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (!args.includes(canonicalUrl) || !args.includes('push')) return runGit(this, args, cwd)
    writes++
    const result = await runGit(this, args, cwd)
    ci.setPull({ sha: candidate, base, branch, closed: true })
    ci.respondWithRun(candidate, oldCandidate)
    return result
  })
  const intent = await queue(b.ticketId, candidate)
  expect(intent).toMatchObject({ status: 'queued', base, candidate })
  await h.runtime.idle()
  const integration = tip()
  expect(git('rev-parse', `${integration}^`)).toBe(candidate)
  const verifiedWithoutReceipt = async () => {
    expect(await delivery(b.ticketId)).toMatchObject({ formal_delivery: { status: 'blocked', missing: ['required_ci'] },
      mainline: { id: intent.id, status: 'verified', integration, verification: { status: 'passed' } } })
    expect(tip()).toBe(integration)
    expect(writes).toBe(1)
    await blocked()
  }
  await verifiedWithoutReceipt()

  const replay = async () => {
    expect(await queue(b.ticketId, candidate)).toMatchObject({ id: intent.id, status: 'verified' })
    await h.runtime.idle()
  }
  await h.restart()
  await h.runtime.idle()
  await expect(hub('orchestrator_queue_merge', { ticket_id: b.ticketId, candidate, ci_status: 'passed' })).rejects.toThrow(/unrecognized key.*ci_status/i)
  await replay()
  await verifiedWithoutReceipt()

  // GitHub can clear pull_requests after the actual fast-forward closes the PR. A different green run cannot replace the original.
  ci.publish(candidate, base, branch)
  ci.detachPull(candidate)
  await replay()
  await verifiedWithoutReceipt()
  originalRun()
  ci.detachPull(candidate, 'failure')
  await replay()
  await verifiedWithoutReceipt()
  const actionResource = `actions/ticket/${b.ticketId}/commit/${candidate}`
  const firstActionsPage = () => hub('orchestrator_read', { resource: actionResource, limit: 32 })
  const livePage = await firstActionsPage()
  expect(livePage.next_offset).toBe(32)
  ci.detachPull(candidate)
  await replay()
  const closed = await delivered(id, 'lowercase', b, intent, base, candidate, integration)
  git('worktree', 'move', b.directory, parkedCheckout)
  const actions = await h.api('GET', evidencePath, undefined, project.id)
  expect(actions).toMatchObject({ status: 200, body: { sha: candidate, satisfied: true,
    checks: [{ name: 'build', run: { url: expect.stringContaining('/actions/runs/') }, job: { url: expect.stringContaining('/job/') },
      artifacts: [{ name: 'candidate-build', url: expect.stringContaining('/actions/artifacts/'), expired: false }] }],
  } })
  await expect(hub('orchestrator_read', { resource: actionResource, offset: livePage.next_offset })).rejects.toThrow(/offset 0 first/)
  const firstPage = await firstActionsPage()
  expect(firstPage.next_offset).toBe(32)
  const rest = await hub('orchestrator_read', { resource: actionResource, offset: firstPage.next_offset })
  expect(rest.next_offset).toBeNull()
  expect(JSON.parse(String(firstPage.text) + String(rest.text))).toEqual(actions.body)
  expect(await h.api('GET', `tickets/${b.ticketId}/actions/${oldCandidate}`, undefined, project.id)).toMatchObject({ status: 404 })
  expect(await h.api('GET', `tickets/${b.ticketId}/actions/HEAD`, undefined, project.id)).toMatchObject({ status: 400 })
  expect(await h.api('GET', `tickets/${b.ticketId}/actions/${candidate.slice(0, 39)}%0A`, undefined, project.id)).toMatchObject({ status: 400 })
  expect(await h.api('GET', evidencePath, undefined, 'wrong-project')).toMatchObject({ status: 409, body: { code: 'staleProject' } })
  ci.publish(candidate, base, branch, 'unapproved-rerun-build')
  await h.restart()
  await h.runtime.idle()
  expect(await h.api('GET', evidencePath, undefined, project.id)).toEqual(actions)
  expect(JSON.parse(String((await read(`actions/ticket/${b.ticketId}/commit/${candidate}`)).text))).toEqual(actions.body)
  const paused = await dispatch(successor)
  expect(paused).toMatchObject({ status: 'quota-paused', reused: false, limits: { ticketTokens: 0 }, reason: 'ticket budget: exhausted' })
  expect(paused).not.toHaveProperty('claim')
  expect(paused).not.toHaveProperty('waitingOn')
  await h.runtime.idle()
  await noSuccessor()
  expect(await dispatch('lowercase')).toMatchObject({ status: 'delivered', reused: true })
  expect(await delivered(id, 'lowercase', b, intent, base, candidate, integration)).toEqual(closed)

  await setSuccessorBudget(80)
  const claim = await claimCombined(id, dispatch)
  expect(await dispatch(successor)).toMatchObject({ reused: true, claim, limits: { ticketTokens: 80 } })
  expect(await h.api('GET', `tickets/${claim.ticketId}/run-limits`, undefined, project.id)).toMatchObject({ status: 200,
    body: { budget: { state: 'available', limitTokens: 80, availableTokens: 80 } } })
  await replay()
  expect(await delivered(id, 'lowercase', b, intent, base, candidate, integration)).toEqual(closed)
  expect(combinedAssignments()).toEqual([{ ticketId: claim.ticketId, session: claim.session }])
  expect(tip()).toBe(integration)
  expect(writes).toBe(1)
}, 180_000)

it.each(['intent stored', 'Git advanced', 'candidate already present', 'external advance during write'] as const)('reconciles mainline when %s', async point => {
  const { git, base, remote, tip, runGit } = mainlineRepository()
  // For the post-push crash, interrupt recovery once more inside the formal gate's external CI read.
  const inFormalCheck = Promise.withResolvers<void>()
  let interruptCI = false
  const ci = actionsHost(async sha => {
    if (!interruptCI || sha !== candidate) return
    interruptCI = false
    const signal = h.runtime.lifetime
    inFormalCheck.resolve()
    await interruptedByRestart(signal)
  })
  await configureCI()
  // Isolate recovery of the last prerequisite here; the serialization scenario above covers the two-way join.
  const { id, workers: { trim: a }, dispatch } = await registerPlan({ start: ['trim'], checkDependsOn: ['trim'] })
  formatLabel(a.directory, 'value.trim()', 'Trim leading and trailing whitespace')
  const candidate = commit(a.directory, 'Trim display labels')
  await recordEvidence(a, id, base, candidate, '1', 'ALERT')
  ci.publish(candidate, undefined, git('-C', a.directory, 'branch', '--show-current'))
  await h.runTool(a.session, 'orchestrator_report', { state: 'ready', summary: 'delivery-check passed; the formatter is delivered.' })
  await h.runtime.idle()
  const blocked = async () => {
    expect(await read(`ticket/${a.ticketId}`)).not.toHaveProperty('ended')
    expect(await read(`plan/${id}/node/trim`)).not.toHaveProperty('delivery')
    expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: ['trim'] })
    expect(combinedAssignments()).toEqual([])
  }
  await blocked()

  const reached = Promise.withResolvers<void>(), lifetime = h.runtime.lifetime
  let interrupted = false, writes = 0
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (!args.includes(canonicalUrl)) return runGit(this, args, cwd)
    const push = args.includes('push')
    if (push) writes++
    const breakHere = !interrupted && (point === 'intent stored' ? args.includes('fetch') : point !== 'candidate already present' && push)
    const run = () => runGit(this, args, cwd)
    if (!breakHere) return run()
    if (point === 'external advance during write') git('-C', a.directory, 'push', remote, `${candidate}:${targetRef}`)
    else await run() // Interrupt after the real fetch or push, before its result reaches the host.
    interrupted = true
    reached.resolve()
    return interruptedByRestart(lifetime)
  })
  if (point === 'candidate already present') {
    git('-C', a.directory, 'push', remote, `${candidate}:${targetRef}`)
    await blocked() // Candidate present before a Hub intent exists is not a delivery.
  }

  const intent = await queue(a.ticketId, candidate)
  expect(intent).toMatchObject({ status: 'queued', base, candidate })
  if (point !== 'candidate already present') {
    await Promise.race([reached.promise, h.runtime.idle().then(() => { throw new Error('Git never reached the interruption point') })])
    const inFlight = (await read(`ticket/${a.ticketId}`)).mainline
    const integration = inFlight && typeof inFlight === 'object' && 'integration' in inFlight ? inFlight.integration : undefined
    expect(tip()).toBe(point === 'Git advanced' ? integration : point === 'intent stored' ? base : candidate)
    expect(inFlight).toMatchObject({ id: intent.id, status: point === 'intent stored' ? 'queued' : 'applying', candidate })
    expect(inFlight).not.toHaveProperty('verification')
    await blocked()
    ci.stopDiscovery()
    interruptCI = point === 'Git advanced'
    await h.restart()
    if (point === 'Git advanced') {
      await Promise.race([inFormalCheck.promise, h.runtime.idle().then(() => { throw new Error('Recovery did not reach the formal CI check') })])
      expect(await read(`ticket/${a.ticketId}`)).toMatchObject({ mainline: { id: intent.id, status: 'verified', integration: tip() } })
      await blocked()
      expect(writes).toBe(1)
      await h.restart()
    }
  }
  await h.runtime.idle()
  const { mainline } = await read(`ticket/${a.ticketId}`)
  if (point === 'candidate already present' || point === 'external advance during write') {
    expect(tip()).toBe(candidate)
    expect(mainline).toMatchObject({ status: 'waiting', actual: candidate })
    expect(mainline).not.toHaveProperty('verification')
    expect(writes).toBe(point === 'candidate already present' ? 0 : 1)
    await blocked()
  } else {
    expect(git('rev-parse', `${tip()}^`)).toBe(candidate)
    expect(mainline).toMatchObject({ id: intent.id, status: 'verified', candidate, actual: tip(), integration: tip(), verification: { status: 'passed' } })
    expect(writes).toBe(1)
    const closed = await delivered(id, 'trim', a, intent, base, candidate, tip())
    const c = await claimCombined(id, dispatch)
    await h.restart()
    await h.runtime.idle()
    expect(await queue(a.ticketId, candidate)).toMatchObject({ id: intent.id, status: 'verified' })
    expect(await dispatch('combined-check')).toMatchObject({ reused: true, claim: c })
    await h.runtime.idle()
    expect(await delivered(id, 'trim', a, intent, base, candidate, tip())).toEqual(closed)
    expect(combinedAssignments()).toEqual([{ ticketId: c.ticketId, session: c.session }])
    expect(writes).toBe(1)
  }
}, 120_000)

it.each(['before final authorization', 'with an ambiguous reply', 'when Git rejects the lease', 'before the remote moves and the host restarts', 'after Git advanced'] as const)(
  'reconciles a Ticket paused %s without holding unrelated work on the same target', async point => {
    const { git, repository, remote, base, tip, runGit } = mainlineRepository()
    const ci = actionsHost()
    await configureCI()
    const { id, workers: { trim: a, lowercase: b }, dispatch } = await registerPlan({ start: labelNodes })
    formatLabel(a.directory, 'value.trim()', 'Trim leading and trailing whitespace')
    const shaA = commit(a.directory, 'Trim display labels')
    formatLabel(b.directory, 'value.toLowerCase()', 'Convert letters to lowercase')
    const shaB = commit(b.directory, 'Lowercase display labels')
    for (const [worker, sha, criterion, expected] of [[a, shaA, '1', 'ALERT'], [b, shaB, '2', '  alert  ']] as const) {
      await recordEvidence(worker, id, base, sha, criterion, expected)
      ci.publish(sha, undefined, git('-C', worker.directory, 'branch', '--show-current'))
      await h.runTool(worker.session, 'orchestrator_report', { state: 'ready', summary: 'Delivery evidence is ready.' })
    }
    await h.runtime.idle()

    const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), pushed = Promise.withResolvers<void>()
    const lifetime = h.runtime.lifetime, pushes: string[][] = []
    let integrationA: string | undefined
    vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
      if (args.includes('commit-tree') && args.includes(shaA)) {
        const result = await runGit(this, args, cwd)
        integrationA = result.trim()
        if (point === 'before final authorization') { reached.resolve(); await release.promise }
        return result
      }
      if (args.includes('push') && args.includes(canonicalUrl)) {
        pushes.push(args)
        if (args.includes(`${integrationA}:${targetRef}`)) {
          reached.resolve()
          await release.promise
          if (point === 'with an ambiguous reply') throw new CliError('Lost Git receive-pack reply')
          if (point === 'after Git advanced') {
            try { await runGit(this, args, cwd) }
            catch (error) { pushed.reject(error); throw error }
            pushed.resolve()
            return interruptedByRestart(lifetime)
          }
          if (point === 'before the remote moves and the host restarts') return interruptedByRestart(lifetime)
        }
      }
      return runGit(this, args, cwd)
    })

    const queuedA = await queue(a.ticketId, shaA)
    let queuedB: Record<string, unknown>
    try {
      await Promise.race([reached.promise, h.runtime.idle().then(() => { throw new Error('A never reached the interruption point') })])
      queuedB = await queue(b.ticketId, shaB)
      expect(queuedB).toMatchObject({ status: 'queued', base, candidate: shaB })
      if (point === 'after Git advanced') {
        release.resolve()
        await pushed.promise
        expect(tip()).toBe(integrationA)
      }
      h.sendUserMessage(h.runtime.masterId, `Pause Ticket ${a.ticketId}`)
      expect(await hub('orchestrator_plan_control', { action: 'pause', planId: id, scope: { kind: 'ticket', ticketId: a.ticketId } }))
        .toMatchObject({ status: 'paused', actions: expect.arrayContaining([{ kind: 'mainline', nodeId: 'trim',
          ticketId: a.ticketId, operationId: queuedA.id, status: point === 'before final authorization' ? 'stopped' : 'stop-requested' }]) })
      if (point === 'when Git rejects the lease') {
        git('-C', repository, 'commit', '-qm', 'Advance the test target', '--allow-empty')
        git('-C', repository, 'push', remote, `HEAD:${targetRef}`)
      }
    } finally {
      release.resolve()
    }
    if (point === 'after Git advanced' || point === 'before the remote moves and the host restarts') await h.restart()
    await h.runtime.idle()

    const aResult = (await read(`ticket/${a.ticketId}`)).mainline
    const bResult = (await read(`ticket/${b.ticketId}`)).mainline
    const aPushes = pushes.filter(args => args.includes(`${integrationA}:${targetRef}`))
    if (point === 'after Git advanced') {
      expect(aResult).toMatchObject({ id: queuedA.id, status: 'verified', integration: integrationA,
        actual: integrationA, verification: { status: 'passed' } })
      expect(tip()).toBe(integrationA)
      expect(aPushes).toHaveLength(1)
      expect(pushes).toHaveLength(1)
      expect(bResult).toMatchObject({ id: queuedB.id, status: 'repair', actual: integrationA })
    } else if (point === 'when Git rejects the lease') {
      expect(aResult).toMatchObject({ id: queuedA.id, status: 'waiting', reason: expect.stringContaining('rejected the lease') })
      expect(tip()).toBe(git('-C', repository, 'rev-parse', 'HEAD'))
      expect(aPushes).toHaveLength(1)
      expect(bResult).toMatchObject({ id: queuedB.id, status: 'repair', actual: tip() })
    } else {
      expect(aResult).toMatchObject({ id: queuedA.id, status: point === 'before final authorization' ? 'queued' : 'applying',
        ...(point === 'before final authorization' ? {} : { integration: integrationA }) })
      expect(aResult).not.toHaveProperty('verification')
      expect(aPushes).toHaveLength(point === 'before final authorization' ? 0 : 1)
      expect(pushes.filter(args => args.includes(`${tip()}:${targetRef}`))).toEqual([
        expect.arrayContaining([`--force-with-lease=${targetRef}:${base}`]),
      ])
      expect(git('rev-parse', `${tip()}^`)).toBe(shaB)
      expect(bResult).toMatchObject({ id: queuedB.id, status: 'verified', integration: tip(), verification: { status: 'passed' } })
      await delivered(id, 'lowercase', b, queuedB, base, shaB, tip())
    }
    expect(await read(`plan/${id}/control`)).toMatchObject({ actions: expect.arrayContaining([{ kind: 'mainline', nodeId: 'trim',
      ticketId: a.ticketId, operationId: queuedA.id,
      status: point === 'after Git advanced' ? 'already-happened'
        : point === 'before final authorization' || point === 'when Git rejects the lease' ? 'stopped' : 'stop-requested' }]) })
    expect(await read(`plan/${id}/node/trim`)).not.toHaveProperty('delivery')
    expect(await dispatch('combined-check')).toMatchObject({ status: 'blocked', waitingOn: point === 'after Git advanced' || point === 'when Git rejects the lease'
      ? ['trim', 'lowercase'] : ['trim'] })
  }, 180_000)

it('records a late Git write after pause and restart without sending it twice', async () => {
  const { git, base, remote, tip, runGit } = mainlineRepository()
  const ci = actionsHost()
  await configureCI()
  const { id, workers: { trim } } = await registerPlan({ start: ['trim'] })
  formatLabel(trim.directory, 'value.trim()', 'Trim leading and trailing whitespace')
  const candidate = commit(trim.directory, 'Trim display labels')
  await recordEvidence(trim, id, base, candidate, '1', 'ALERT')
  ci.publish(candidate, undefined, git('-C', trim.directory, 'branch', '--show-current'))
  await h.runTool(trim.session, 'orchestrator_report', { state: 'ready', summary: 'Delivery evidence is ready.' })
  await h.runtime.idle()

  let requests = 0, integration = '', readOldAfterFailure = false
  vi.spyOn(Commands.prototype, 'git').mockImplementation(async function (this: Commands, args, cwd) {
    if (args.includes(canonicalUrl) && args.includes('push')) {
      requests++
      integration = args.at(-1)!.split(':')[0]!
      throw new CliError('Lost Git receive-pack reply')
    }
    const output = await runGit(this, args, cwd)
    if (requests && args.includes(canonicalUrl) && args.includes('fetch') && tip() === base) readOldAfterFailure = true
    return output
  })
  const queued = await queue(trim.ticketId, candidate)
  await h.runtime.idle()
  expect(readOldAfterFailure).toBe(true)
  expect(await read(`ticket/${trim.ticketId}`)).toMatchObject({ mainline: { id: queued.id, status: 'applying' } })
  const control = (action: 'pause' | 'resume') => {
    h.sendUserMessage(h.runtime.masterId, `${action === 'pause' ? 'Pause' : 'Resume'} Ticket ${trim.ticketId}`)
    return hub('orchestrator_plan_control', { action, planId: id, scope: { kind: 'ticket', ticketId: trim.ticketId } })
  }
  expect(await control('pause')).toMatchObject({ actions: expect.arrayContaining([
    expect.objectContaining({ kind: 'mainline', operationId: queued.id, status: 'stop-requested' }),
  ]) })
  git('-C', trim.directory, 'push', `--force-with-lease=${targetRef}:${base}`, remote, `${integration}:${targetRef}`)
  await h.restart()
  await vi.waitFor(async () => {
    await h.runtime.idle()
    expect(await read(`plan/${id}/control`)).toMatchObject({ actions: expect.arrayContaining([
      expect.objectContaining({ kind: 'mainline', operationId: queued.id, status: 'already-happened' }),
    ]) })
  }, { timeout: 15_000 })
  expect(tip()).toBe(integration)
  expect(requests).toBe(1)
  expect(await read(`plan/${id}/node/trim`)).not.toHaveProperty('delivery')
}, 120_000)
