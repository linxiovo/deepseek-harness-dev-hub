import { once } from 'node:events'
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

/** Give the fixture's own Runtime registrations a loopback listener, including after a remount. */
async function listen(host: Host) {
  const web = host.ctx.webServer
  let route: Parameters<typeof web.register>[0] | undefined
  vi.spyOn(web, 'register').mockImplementation(registered => {
    route = registered
    return () => { if (route === registered) route = undefined }
  })
  const server = createServer(async (req, res) => {
    if (!route || !('handler' in route) || !req.url?.startsWith(`${route.path}/`)) { res.writeHead(404).end(); return }
    try { await route.handler(req, res) }
    catch (error) { res.destroy(error instanceof Error ? error : undefined) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address')
  Object.assign(web, { port: address.port })
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

it('reads only the mounted Doc Tree snapshots and follows the actual mainline revision across recovery and merge', async () => {
  const runCommand = Commands.prototype.run
  const host = await startRuntime(undefined, { separateCheckout: true })
  let listener: Server | undefined
  try {
    // Keep the host's unrelated CLI stubs, but run Git through the production adapter and its isolated environment.
    vi.mocked(Commands.prototype.git).mockRestore()
    const run = vi.mocked(Commands.prototype.run), simulate = run.getMockImplementation()!
    run.mockImplementation(function (this: Commands, program, args, cwd, input) {
      return (program === 'git' ? runCommand : simulate).call(this, program, args, cwd, input)
    })
    const { git, repository } = host.localGit!
    const ref = 'refs/heads/published-docs'
    const leaf = 'docs/接口 contract.markdown'
    const markdown = '# Published docs\n\n[接口](docs/接口%20contract.markdown)\n\n'
    const contract = '# 已发布接口\n\n保留尾部换行。\n\n'
    git('switch', '-qc', 'published-docs')
    mkdirSync(join(repository, 'docs'))
    writeFileSync(join(repository, leaf), contract)
    writeFileSync(join(repository, 'DOCS.md'), markdown)
    writeFileSync(join(repository, 'link.md'), '# A regular mainline document\n')
    git('add', '--', leaf, 'DOCS.md', 'link.md')
    git('commit', '-qm', 'publish the initial Doc Tree')
    const base = git('rev-parse', 'HEAD')

    git('switch', '-q', 'main')
    writeFileSync(join(repository, 'DOCS.md'), '# The checkout HEAD is not the published ref\n')
    git('add', '--', 'DOCS.md')
    git('commit', '-qm', 'diverge from the configured ref')
    const settings = host.runtime.store.settings().executor
    await host.runtime.settings.save('executor', { ...settings, baseRef: ref }, host.runtime.store.blockRevision('executor'), 'panel')
    const registration = await host.api('POST', 'projects', { repository: 'acme/widgets', workspace: repository, baseRef: ref })
    expect(registration).toMatchObject({ status: 200, body: { restarting: true } })
    const { project: { id: projectId } } = z.object({ project: z.object({ id: z.string() }) }).parse(registration.body)

    const { server, origin } = await listen(host)
    listener = server
    await host.restart()
    const read = async (query: Record<string, string> = {}, scope: string | null = projectId,
      headers: Record<string, string> = { 'x-orchestrator-request': '1' }) => {
      const url = new URL('/orchestrator/api/doc-tree', origin)
      url.search = new URLSearchParams(query).toString()
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000),
        headers: { origin, ...(scope === null ? {} : { 'x-orchestrator-project-id': scope }), ...headers } })
      return { status: response.status, body: await response.json() as unknown }
    }
    const mainline = (commit: string, text: string, path = 'DOCS.md') => ({
      status: 200, body: { path, markdown: text, source: { kind: 'mainline', ref, commit } },
    })
    expect(await read()).toEqual(mainline(base, markdown))
    expect(await read({ path: leaf })).toEqual(mainline(base, contract, leaf))
    expect(await read({}, null)).toMatchObject({ status: 409, body: { code: 'projectScopeRequired' } })

    const replacement = join(host.directory, 'replacement-checkout')
    git('clone', '-q', '--no-hardlinks', '--branch', 'published-docs', repository, replacement)
    git('-C', replacement, 'remote', 'set-url', 'origin', git('remote', 'get-url', 'origin'))
    const replacementMarkdown = '# Another clone with the same GitHub origin\n'
    writeFileSync(join(replacement, 'DOCS.md'), replacementMarkdown)
    git('-C', replacement, '-c', 'user.name=Doc Tree Test', '-c', 'user.email=doc-tree@example.test',
      'commit', '-qam', 'Add private documentation in the other clone')
    const parked = `${repository}-parked`
    renameSync(repository, parked)
    try {
      symlinkSync(replacement, repository, process.platform === 'win32' ? 'junction' : 'dir')
      try {
        expect(await read()).toEqual({ status: 500, body: { error: 'Doc Tree read failed.' } })
        expect(await read({ path: leaf })).toEqual({ status: 500, body: { error: 'Doc Tree read failed.' } })
      } finally { rmSync(repository, { recursive: true, force: true }) }
      renameSync(replacement, repository)
      try { expect(await read()).toEqual({ status: 500, body: { error: 'Doc Tree read failed.' } }) }
      finally { renameSync(repository, replacement) }
    } finally {
      renameSync(parked, repository)
    }
    expect(await read()).toEqual(mainline(base, markdown))
    expect(await read({}, 'stale-project')).toMatchObject({ status: 409, body: { code: 'staleProject' } })
    expect(await read({}, projectId, {})).toMatchObject({ status: 403 })
    expect(await read({}, projectId, { 'x-orchestrator-request': '1', origin: 'https://elsewhere.example' })).toMatchObject({ status: 403 })

    const linkTarget = join(host.directory, 'link-target')
    writeFileSync(linkTarget, 'DOCS.md')
    const linkBlob = git('hash-object', '-w', '--', linkTarget)
    async function candidate(seed: string, extra: (worktree: string, command: (...args: string[]) => string) => void) {
      const { ticket } = await host.acceptedTicket(feishu(seed, `@bot Update the Doc Tree for ticket ${seed}`))
      const worktree = realpathSync.native(ticket.execution!.directory)
      const command = (...args: string[]) => git('-C', worktree, ...args)
      const markdown = `# Ticket ${seed} only\n\n候选文档\n\n`
      writeFileSync(join(worktree, 'DOCS.md'), markdown)
      command('add', '--', 'DOCS.md')
      extra(worktree, command)
      command('commit', '-qm', `commit ticket ${seed} docs`)
      const assignment = ticket.assignments.at(-1)!
      return { ticketId: ticket.id, worktree, markdown, commit: command('rev-parse', 'HEAD'),
        assignment: assignment.id, generation: assignment.writer!.generation }
    }
    const one = await candidate('1', (_worktree, command) => {
      // Write the symlink mode directly: no Developer Mode or elevated filesystem symlink permission on Windows.
      command('update-index', '--cacheinfo', `120000,${linkBlob},link.md`)
    })
    const two = await candidate('2', (worktree, command) => {
      writeFileSync(join(worktree, 'docs/two-only.md'), '# Only in ticket two\n')
      command('add', '--', 'docs/two-only.md')
    })
    expect(one.worktree).not.toBe(two.worktree)
    writeFileSync(join(one.worktree, 'DOCS.md'), '# Staged but not committed\n')
    git('-C', one.worktree, 'add', '--', 'DOCS.md')
    writeFileSync(join(one.worktree, 'DOCS.md'), '# Unstaged and not committed\n')
    writeFileSync(join(one.worktree, 'untracked.md'), '# Untracked and not committed\n')

    const ticketDoc = ({ ticketId, worktree, commit, markdown }: typeof one, unmerged = true) => ({
      status: 200, body: { path: 'DOCS.md', markdown, source: { kind: 'ticket', ticketId, worktree, commit, unmerged } },
    })
    expect(await read({ ticketId: one.ticketId })).toEqual(ticketDoc(one))
    expect(await read({ ticketId: two.ticketId })).toEqual(ticketDoc(two))
    expect(await read()).toEqual(mainline(base, markdown))
    expect(await read({ path: 'docs/two-only.md', ticketId: two.ticketId })).toMatchObject({ status: 200, body: { markdown: '# Only in ticket two\n' } })
    expect(await read({ path: 'docs/two-only.md' })).toMatchObject({ status: 404 })
    expect(await read({ path: 'docs/two-only.md', ticketId: one.ticketId })).toMatchObject({ status: 404 })
    expect(await read({ path: 'untracked.md', ticketId: one.ticketId })).toMatchObject({ status: 404 })
    expect(await read({ path: 'link.md' })).toEqual(mainline(base, '# A regular mainline document\n', 'link.md'))
    expect(await read({ path: 'link.md', ticketId: one.ticketId })).toMatchObject({ status: 404 })
    expect(await read({ ticketId: '0'.repeat(32) })).toMatchObject({ status: 404 })
    for (const ticketId of ['acme/widgets', ref, two.commit]) {
      expect([400, 404]).toContain((await read({ ticketId })).status)
    }
    for (const path of ['shared.txt', 'docs/../DOCS.md', '../DOCS.md', 'docs\\..\\DOCS.md', '/DOCS.md', 'C:/DOCS.md']) {
      expect(await read({ path, ticketId: one.ticketId })).toMatchObject({ status: 400 })
    }

    await host.restart()
    expect(await read({ ticketId: one.ticketId })).toEqual(ticketDoc(one))
    expect(await read({ ticketId: two.ticketId })).toEqual(ticketDoc(two))
    const remote = join(host.directory, 'published.git')
    git('init', '--bare', '-q', remote)
    git('switch', '-qc', 'observed-mainline', ref)
    git('merge', '--no-ff', '-qm', 'integrate ticket one', one.commit)
    const integration = git('rev-parse', 'HEAD')
    const published = '# From the observed target revision after integration\n'
    writeFileSync(join(repository, 'DOCS.md'), published)
    git('commit', '-qam', 'advance the observed target revision')
    const actual = git('rev-parse', 'HEAD')
    git('push', '-q', remote, `HEAD:${ref}`)
    git('switch', '-q', 'main')
    expect(await read()).toEqual(mainline(base, markdown))
    const observed = new Date().toISOString()
    host.runtime.store.set(KV.mainline.ticket(one.ticketId), [{
      id: `integration-${one.ticketId}`, ticket_id: one.ticketId, queued_at: observed, applying_at: observed, observed_at: observed,
      target: { repository: realpathSync.native(repository), slug: 'acme/widgets', ref }, base, candidate: one.commit,
      assignment: one.assignment, generation: one.generation, status: 'verified', integration, actual,
      verification: { status: 'passed', at: observed, method: 'integration_on_target' },
    }])
    expect(git('rev-parse', ref)).toBe(base)
    expect(await read()).toMatchObject(mainline(actual, published))
    expect(await read({ ticketId: one.ticketId })).toEqual(ticketDoc(one, false))
    git('update-ref', ref, actual, base)
    expect(await read()).toMatchObject(mainline(actual, published))
    expect(await read({ ticketId: one.ticketId })).toEqual(ticketDoc(one, false))
    expect(await read({ ticketId: two.ticketId })).toEqual(ticketDoc(two))
    expect(await read({ path: 'link.md' })).toMatchObject({ status: 404 })

    git('worktree', 'move', one.worktree, join(host.directory, 'moved-ticket-one'))
    expect(await read({ ticketId: one.ticketId })).toMatchObject({ status: 404 })
    git('worktree', 'move', two.worktree, one.worktree)
    expect(await read({ ticketId: one.ticketId })).toMatchObject({ status: 404 })

    const object = git('rev-parse', `${actual}:${leaf}`)
    rmSync(join(repository, '.git', 'objects', object.slice(0, 2), object.slice(2)))
    const failed = await read({ path: leaf })
    expect(failed).toMatchObject({ status: 500, body: { error: expect.any(String) } })
    expect(JSON.stringify(failed.body)).not.toContain(object)
    expect(JSON.stringify(failed.body)).not.toContain(JSON.stringify(repository).slice(1, -1))
    expect(JSON.stringify(failed.body)).not.toMatch(/fatal:|cat-file/i)
  } finally {
    try { await listener?.[Symbol.asyncDispose]() }
    finally { await host.stop() }
  }
}, 45_000)
