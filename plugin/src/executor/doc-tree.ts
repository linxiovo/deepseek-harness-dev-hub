import { createHash } from 'node:crypto'
import { dirname, posix } from 'node:path'
import { decodeHTML } from 'entities'
import GithubSlugger from 'github-slugger'
import { Marked, Parser } from 'marked'
import { z } from 'zod'
import { CliError, type Commands } from '../infra/commands.ts'

export interface DocTreeDocument {
  path: string
  markdown: string
  source: { kind: 'mainline'; ref: string; commit: string; observedAt?: string }
    | { kind: 'ticket'; ticketId: string; worktree: string; commit: string; unmerged: boolean }
}

export interface DocTreeIssue {
  kind: 'broken-link' | 'invalid-navigation' | 'invalid-declaration' | 'unreachable'
  path: string
  target?: string
  detail?: string
}

export interface DocTreeScope {
  root: string | null
  routes: readonly string[]
  leaves: readonly string[]
  documents?: readonly string[]
}

interface DocLink {
  target: string
  navigation: boolean
}

interface TreeEntry {
  mode: string
  type: string
  oid: string
}

type GitRead = (...args: string[]) => Promise<string>

const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const unsafePathCharacter = /[\u0000-\u001f\u007f\\]/
const maxLinkTargets = 512
const maxDocumentBytes = 1024 * 1024
const objectOptions = ['--no-replace-objects', '--literal-pathspecs']
const isMarkdownDocument = (path: string): boolean => /\.(?:md|markdown)$/i.test(path)

export const docTreePathSchema = z.string().refine(path => path.length <= 512 && isMarkdownDocument(path)
  && !/[\\:\p{Cc}\p{Cs}]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'),
  'Expected a repository-relative Markdown path')
const docPaths = z.array(docTreePathSchema).refine(paths => paths.length <= 100, 'At most 100 paths may be declared')
export const docTreeScopeSchema = z.strictObject({ root: docTreePathSchema.nullable(), routes: docPaths, leaves: docPaths })
export const docTreeImpactSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('updated'), documents: docPaths.refine(paths => paths.length > 0), contracts: docPaths }),
  z.strictObject({ kind: z.literal('unchanged'), reason: z.string().trim().min(1).max(1000) }),
])

function nulRecords(output: string): string[] {
  if (!output) return []
  if (!output.endsWith('\0') || output.includes('\uFFFD')) throw new Error('Invalid NUL-delimited Git output')
  const records = output.slice(0, -1).split('\0')
  if (records.includes('')) throw new Error('Empty record in NUL-delimited Git output')
  return records
}

function declaredPath(path: string): boolean {
  return !unsafePathCharacter.test(path) && !/^[^/]+:/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
}

const markdown = new Marked()

function parseDocument(text: string): { links: DocLink[]; anchors: Set<string> } {
  const links: DocLink[] = []
  const anchors = new Set<string>()
  const slugs = new GithubSlugger()
  const parser = new Parser()
  parser.textRenderer.html = () => ''
  for (const block of markdown.lexer(text)) {
    const navigation = block.type === 'table' || block.type === 'list'
    markdown.walkTokens([block], token => {
      if (token.type === 'link' || token.type === 'image') links.push({ target: token.href, navigation: navigation && token.type === 'link' })
      if (token.type === 'heading') {
        if (!token.tokens) throw new Error('Markdown heading could not be parsed for Doc Tree evidence')
        anchors.add(slugs.slug(decodeHTML(parser.parseInline(token.tokens, parser.textRenderer))))
      }
      if (token.type === 'html' && !/^\s*<!--/.test(token.raw)) {
        for (const match of token.raw.matchAll(/<[a-z][\w-]*\b[^<>]*?\s(?:id|name)=(?:"([^"]+)"|'([^']+)')[^<>]*>/gi)) {
          anchors.add(decodeHTML(match[1] ?? match[2]!))
        }
      }
    })
  }
  return { links, anchors }
}

function localTarget(from: string, href: string): { path: string; directory: boolean; anchor?: string } | 'unsafe' | undefined {
  const target = decodeHTML(href)
  if (/^file:/i.test(target) || /^[a-z]:/i.test(target)) return 'unsafe'
  if (/^\/\/[^/]/.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined
  const raw = target.split(/[?#]/, 1)[0]
  const fragment = target.indexOf('#')
  let decoded: string
  let anchor: string | undefined
  try {
    decoded = decodeURIComponent(raw ?? '')
    anchor = fragment < 0 ? undefined : decodeURIComponent(target.slice(fragment + 1)) || undefined
  }
  catch { return 'unsafe' }
  if (!decoded) return anchor ? { path: from, directory: false, anchor } : undefined
  if (unsafePathCharacter.test(decoded) || /^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(decoded)) return 'unsafe'
  const path = posix.join(posix.dirname(from), decoded).replace(/\/$/, '')
  if (path === '..' || path.startsWith('../')) return 'unsafe'
  return { path, directory: decoded.endsWith('/'), anchor }
}

const regularFile = (entry: TreeEntry | undefined): entry is TreeEntry =>
  entry?.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')

async function treeEntry(git: GitRead, commit: string, path: string): Promise<TreeEntry | undefined> {
  const output = await git('ls-tree', '--full-tree', '-z', `--abbrev=${commit.length}`, commit, '--', path)
  if (!output) return undefined
  const match = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+)\t/.exec(output)
  if (!match || match[3]!.length !== commit.length || output.slice(match[0].length) !== `${path}\0`)
    throw new Error('Unexpected Doc Tree Git entry')
  return { mode: match[1]!, type: match[2]!, oid: match[3]! }
}

const unknownLazyFetch = (error: unknown): boolean => error instanceof CliError && [1, 129].includes(error.exitCode ?? 0)
  && error.message.startsWith('unknown option: --no-lazy-fetch')

async function requireCompleteClone(git: GitRead): Promise<void> {
  try {
    await git('config', '--includes', '--name-only', '--get-regexp', '^(extensions[.]partialclone|remote[.].*[.](promisor|partialclonefilter))$')
  } catch (error) {
    if (error instanceof CliError && error.exitCode === 1) return
    throw error
  }
  throw new Error('Doc Tree cannot inspect a partial clone on this Git version; use a complete clone or upgrade Git')
}

/** Use local Git plumbing only, independent of inherited repository, object, transport and config overrides. */
export async function docTreeReadCommands(commands: Pick<Commands, 'withIsolatedGit'>): Promise<Pick<Commands, 'git'>> {
  const isolated = commands.withIsolatedGit({ LC_ALL: 'C', GIT_CONFIG_GLOBAL: '', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_GRAFT_FILE: '' })
  // A Windows executable in the checkout must not shadow Git from PATH.
  const cwd = dirname(process.execPath)
  let lazyFetchOption = ['--no-lazy-fetch']
  try { await isolated.git([...lazyFetchOption, '--version'], cwd) }
  catch (error) {
    if (!unknownLazyFetch(error)) throw error
    lazyFetchOption = []
  }
  const options = [...lazyFetchOption, ...objectOptions, '--no-pager', '-c', 'core.commitGraph=false']
  const invoke = (directory: string, args: string[]) => isolated.git([...options, '-C', directory, ...args], cwd)
  return { git: async (args, directory) => {
    // Older Git cannot disable lazy fetch. Metadata probes are safe; reject promisors before opening objects.
    if (!lazyFetchOption.length && (args[0] === 'merge-base' || args[0] === 'ls-tree' || args[0] === 'cat-file'
      || args[0] === 'rev-parse' && args.includes('--verify') && !args.includes('--symbolic-full-name')))
      await requireCompleteClone((...args) => invoke(directory, args))
    return invoke(directory, args)
  } }
}

/** Read a committed, exact regular Markdown path. Non-text and oversized blobs are not documents. */
export async function readDocTreeMarkdown(git: GitRead, commit: string, path: string): Promise<string | undefined> {
  if (!fullSha.test(commit)) throw new Error('Doc Tree requires a full commit ID')
  const entry = await treeEntry(git, commit, path)
  if (!regularFile(entry) || (await git('cat-file', '-t', entry.oid)).trim() !== 'blob') return undefined
  const sizeLine = (await git('cat-file', '-s', entry.oid)).trim()
  if (!/^\d+$/.test(sizeLine)) throw new Error('Invalid Doc Tree blob size')
  const size = Number(sizeLine)
  if (size > maxDocumentBytes) return undefined
  const text = await git('cat-file', 'blob', entry.oid)
  // Commands decodes UTF-8 lossily. A real replacement character round-trips to the same object ID.
  if (text.includes('\uFFFD') && createHash(commit.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${size}\0`).update(text).digest('hex') !== entry.oid) return undefined
  if (Buffer.byteLength(text) !== size) throw new Error('Incomplete Doc Tree blob output')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return undefined
  return text
}

/** Check a scoped Doc Tree and its link targets in an already verified immutable Git snapshot. */
export async function inspectDocuments(git: GitRead, candidate: string, scope: DocTreeScope, changed: ReadonlySet<string>): Promise<DocTreeIssue[]> {
  const { root, routes, leaves } = scope
  const issues: DocTreeIssue[] = []
  const entries = new Map<string, TreeEntry | undefined>()
  const lookup = async (path: string): Promise<TreeEntry | undefined> => {
    if (entries.has(path)) return entries.get(path)
    const entry = await treeEntry(git, candidate, path)
    entries.set(path, entry)
    return entry
  }

  if (root === null) {
    if (await lookup('DOCS.md')) issues.push({ kind: 'invalid-declaration', path: 'DOCS.md', detail: 'The candidate has a conventional root; declare its navigation' })
    for (const path of [...routes, ...leaves]) issues.push({ kind: 'invalid-declaration', path, detail: 'Routes and leaves require a root document' })
    return issues
  }

  const declarations = new Map<string, boolean>()
  const declare = (path: string, route: boolean): void => {
    if (!declaredPath(path)) issues.push({ kind: 'invalid-declaration', path, detail: 'Expected a repository-relative POSIX file path' })
    else if (declarations.has(path)) issues.push({ kind: 'invalid-declaration', path, detail: 'Document is declared more than once' })
    else declarations.set(path, route)
  }
  declare(root, true)
  for (const path of routes) declare(path, true)
  for (const path of leaves) declare(path, false)
  for (const path of new Set(scope.documents)) {
    if (!declarations.has(path) && (!declaredPath(path) || await lookup(path))) {
      issues.push({ kind: 'invalid-declaration', path, detail: 'A changed document that remains in the candidate needs a route or leaf declaration' })
    }
  }

  const edges = new Map<string, Set<string>>()
  const parsed = new Map<string, ReturnType<typeof parseDocument>>()
  const readDocument = async (entry: TreeEntry) => {
    const cached = parsed.get(entry.oid)
    if (cached) return cached
    const document = parseDocument(await git('cat-file', 'blob', entry.oid))
    parsed.set(entry.oid, document)
    return document
  }
  const distinctTargets = new Set<string>()
  for (const [path, route] of declarations) {
    const entry = await lookup(path)
    if (!regularFile(entry)) {
      issues.push({ kind: 'invalid-declaration', path, detail: 'Expected a regular file in the candidate' })
      continue
    }
    const children = new Set<string>()
    edges.set(path, children)
    const links = new Map<string, { target: string; resolved: string; directoryOnly: boolean; edge: boolean; anchor?: string }>()
    for (const { target, navigation } of (await readDocument(entry)).links) {
      const local = localTarget(path, target)
      if (!local) continue
      if (local === 'unsafe') { issues.push({ kind: 'broken-link', path, target }); continue }
      const directoryIndex = posix.join(local.path, 'DOCS.md')
      const alias = local.directory && declarations.has(directoryIndex)
      const resolved = alias ? directoryIndex : local.path
      distinctTargets.add(resolved)
      if (distinctTargets.size > maxLinkTargets) {
        throw new Error(`Doc Tree check incomplete: more than ${maxLinkTargets} distinct local targets while reading ${path}. Narrow the document scope or split oversized indexes.`)
      }
      const edge = route && navigation && (resolved !== path || !local.anchor)
      links.set(target, { target, resolved, directoryOnly: local.directory && !alias, edge: edge || !!links.get(target)?.edge, anchor: local.anchor })
    }
    for (const { target, resolved, directoryOnly, edge, anchor } of links.values()) {
      const linked = resolved === '.' ? undefined : await lookup(resolved)
      const directory = resolved === '.' || linked?.mode === '040000'
      const file = regularFile(linked) && !directoryOnly
      if (!file && !directory) {
        issues.push({ kind: 'broken-link', path, target })
      } else if (file && anchor && isMarkdownDocument(resolved) && !(await readDocument(linked)).anchors.has(anchor)) {
        issues.push({ kind: 'broken-link', path, target })
      }
      if (edge && declarations.has(resolved)) {
        if (file) children.add(resolved)
        else issues.push({ kind: 'invalid-navigation', path, target })
      } else if (edge && file && isMarkdownDocument(resolved) && changed.has(resolved)) {
        issues.push({ kind: 'invalid-declaration', path: resolved, target: path, detail: 'A changed navigation target needs a route or leaf declaration' })
      }
    }
  }

  const visited = new Set<string>(), visiting = new Set<string>()
  const visit = (path: string): void => {
    if (visited.has(path)) return
    visiting.add(path)
    for (const child of edges.get(path) ?? []) {
      if (visiting.has(child)) issues.push({ kind: 'invalid-navigation', path, target: child, detail: 'Navigation cycle' })
      else visit(child)
    }
    visiting.delete(path)
    visited.add(path)
  }
  visit(root)
  for (const path of edges.keys()) if (!visited.has(path)) issues.push({ kind: 'unreachable', path })
  for (const path of edges.keys()) visit(path)
  return issues
}

/** Checks the declared navigation and local link targets in the exact candidate snapshot. */
export async function checkDocTree(
  commands: Pick<Commands, 'git'>, worktree: string, base: string, candidate: string,
  scope: DocTreeScope, signal?: AbortSignal,
): Promise<{ changes: string[]; issues: DocTreeIssue[] }> {
  if (!fullSha.test(candidate) || !fullSha.test(base)) throw new Error('Doc Tree requires full base and candidate commit SHAs')
  base = base.toLowerCase()
  candidate = candidate.toLowerCase()
  let options = ['--no-lazy-fetch', ...objectOptions]
  const git = async (...args: string[]): Promise<string> => {
    signal?.throwIfAborted()
    const output = await commands.git([...options, ...args], worktree)
    signal?.throwIfAborted()
    return output
  }
  const assertHead = async (): Promise<void> => {
    if ((await git('rev-parse', '--verify', 'HEAD^{commit}')).trim() !== candidate) {
      throw new Error('Doc Tree candidate is no longer the worktree HEAD')
    }
  }

  try { await assertHead() }
  catch (error) {
    if (!unknownLazyFetch(error)) throw error
    options = objectOptions
    await requireCompleteClone(git)
    await assertHead()
  }
  if ((await git('rev-parse', '--verify', `${base}^{commit}`)).trim() !== base) throw new Error('Doc Tree base is not a pinned commit')
  await git('merge-base', '--is-ancestor', base, candidate)
  const changes = nulRecords(await git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-relative', base, candidate, '--')).sort()
  const issues = await inspectDocuments(git, candidate, scope, new Set(changes))
  await assertHead()
  return { changes, issues }
}
