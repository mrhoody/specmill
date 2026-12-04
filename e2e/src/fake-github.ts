/**
 * A fake GitHub behind a fake `gh` (`e2e/bin/gh`). Specmill's plugins reach GitHub only through `gh`, so the shim
 * forwards each call here and this class answers from in-memory repositories. The caller's account comes from
 * `FAKE_GH_LOGIN` or its `GH_CONFIG_DIR`, as with a real `gh` login.
 *
 * It covers the commands Spec Buddy and dsh-superagent run: `gh api` on the REST paths they read and write (with
 * `--include`, `--paginate --slurp`, `--jq` and `-f`/`-F` fields), the GraphQL linked-pull query, `gh issue create`,
 * `gh pr create`, and `gh auth`. A mention of a login in a new issue or comment notifies that login, as GitHub does.
 */
import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const GH_BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gh')
export const GH_BIN_DIR = dirname(GH_BIN)

export interface Account { login: string; type: 'User' | 'Bot' }
export interface Issue { number: number; title: string; body: string; author: string; state: 'OPEN' | 'CLOSED'; createdAt: string; updatedAt: string }
export interface Pull { number: number; title: string; body: string; author: string; head: string; base: string; state: 'OPEN' | 'CLOSED' | 'MERGED'
  createdAt: string
  /** Issues this pull request closes (GitHub's closing references). */
  closes: number[]
  /** Issues it mentions without closing; GitHub records a cross-reference on each. */
  mentions: number[] }
export interface Comment { id: number; number: number; body: string; author: string; createdAt: string }
export interface Notification { id: string; login: string; repo: string; number: number; pr: boolean; title: string; reason: string; updatedAt: string }
export interface Repo { issues: Issue[]; pulls: Pull[]; comments: Comment[]; next: number
  /** A bare repository standing in for the remote: pull requests read their head commit from it. */
  bare?: string }
export interface GhCall { args: string[]; login: string; code: number }

interface Request { args: string[]; stdin: string; cwd: string; configDir: string; login: string }
interface Result { code: number; stdout: string; stderr: string }
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message) } }

export class FakeGitHub {
  readonly repos = new Map<string, Repo>()
  readonly notifications: Notification[] = []
  readonly calls: GhCall[] = []
  private readonly accounts = new Map<string, Account>()
  private server?: Server
  private commentIds = 5000
  url = ''

  constructor(readonly host = 'github.com') {}

  /** Signs `account` in for a `GH_CONFIG_DIR`, as `gh auth login` would. */
  signIn(configDir: string, account: Account): void { this.accounts.set(configDir, account) }

  repo(name: string): Repo {
    let repo = this.repos.get(name)
    if (!repo) this.repos.set(name, repo = { issues: [], pulls: [], comments: [], next: 1 })
    return repo
  }

  /** Opens an issue as `author`; mentions in its body notify the mentioned logins. */
  openIssue(repoName: string, author: string, title: string, body: string): Issue {
    const repo = this.repo(repoName), at = now()
    const issue: Issue = { number: repo.next++, title, body, author, state: 'OPEN', createdAt: at, updatedAt: at }
    repo.issues.push(issue)
    this.notify(repoName, issue.number, false, title, body, author)
    return issue
  }

  /** Comments on an issue or pull request as `author`; mentions notify the mentioned logins. */
  comment(repoName: string, number: number, author: string, body: string): Comment {
    const repo = this.repo(repoName)
    const target = this.thread(repo, number)
    const comment: Comment = { id: ++this.commentIds, number, body, author, createdAt: now() }
    repo.comments.push(comment)
    this.notify(repoName, number, 'head' in target, target.title, body, author)
    return comment
  }

  /** Opens a pull request as `author`, the way a worker's `gh pr create` would. */
  openPull(repoName: string, pull: Omit<Pull, 'number' | 'state' | 'createdAt'>): Pull {
    const repo = this.repo(repoName)
    const created: Pull = { ...pull, number: repo.next++, state: 'OPEN', createdAt: now() }
    repo.pulls.push(created)
    return created
  }

  issueUrl(repo: string, number: number): string { return `https://${this.host}/${repo}/issues/${number}` }
  pullUrl(repo: string, number: number): string { return `https://${this.host}/${repo}/pull/${number}` }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        let result: Result
        let request: Request | undefined
        try {
          request = JSON.parse(body) as Request
          result = this.gh(request)
        } catch (error) { result = { code: 1, stdout: '', stderr: `fake GitHub error: ${String(error)}\n` } }
        this.calls.push({ args: request?.args ?? [], login: request ? this.whoami(request)?.login ?? '' : '', code: result.code })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      })
    })
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => { this.server?.closeAllConnections(); this.server?.close(() => resolve()) ?? resolve() })
  }

  private whoami(request: Request): Account | undefined {
    if (request.login) return { login: request.login, type: 'User' }
    return this.accounts.get(request.configDir)
  }

  private gh(request: Request): Result {
    const [command, sub] = request.args
    // git's credential helper asks this; there is nothing to hand out.
    if (command === 'auth' && sub === 'git-credential') return { code: 0, stdout: '', stderr: '' }
    const account = this.whoami(request)
    if (!account) return fail('You are not logged into any GitHub hosts. To log in, run: gh auth login', 4)
    if (command === 'auth' && sub === 'status') return { code: 0, stdout: '', stderr: `Logged in to ${this.host} account ${account.login}\n` }
    try {
      if (command === 'api') return this.api(request, account)
      if (command === 'issue' && sub === 'create') return this.issueCreate(request, account)
      if (command === 'pr' && sub === 'create') return this.prCreate(request, account)
    } catch (error) {
      if (error instanceof HttpError) return fail(`gh: ${error.message} (HTTP ${error.status})`)
      throw error
    }
    return fail(`fake gh: unsupported command: gh ${request.args.slice(0, 2).join(' ')}`)
  }

  private api(request: Request, account: Account): Result {
    const { positional, fields, jq, method, include, paginate, slurp } = parseApi(request.args.slice(1))
    const endpoint = positional[0] ?? ''
    const verb = (method ?? (Object.keys(fields).length ? 'POST' : 'GET')).toUpperCase()
    let value: unknown
    if (endpoint === 'user') value = { login: account.login, type: account.type, id: 1000 + account.login.length }
    else if (endpoint === 'graphql') value = this.graphql(String(fields.query ?? ''), fields)
    else {
      const match = /^repos\/([^/]+\/[^/?]+)\/?([^?]*)(?:\?(.*))?$/.exec(endpoint)
      if (!match) throw new HttpError(404, 'Not Found')
      const [, name, path, query] = match
      if (!this.repos.has(name!)) throw new HttpError(404, 'Not Found')
      value = this.rest(verb, name!, path!, new URLSearchParams(query ?? ''), fields, account)
    }
    if (paginate && slurp) value = [value]
    if (include) {
      const headers = ['HTTP/2.0 200 OK', 'Content-Type: application/json; charset=utf-8', 'X-Poll-Interval: 60', `Etag: W/"fake-${this.calls.length}"`]
      return { code: 0, stdout: `${headers.join('\r\n')}\r\n\r\n${JSON.stringify(value)}`, stderr: '' }
    }
    return output(value, jq)
  }

  /** The REST paths under `repos/<owner>/<name>/`. */
  private rest(verb: string, name: string, path: string, query: URLSearchParams, fields: Record<string, unknown>, account: Account): unknown {
    const repo = this.repo(name)
    const since = Date.parse(query.get('since') ?? '') || 0
    let m: RegExpExecArray | null
    if (path === '' && verb === 'GET') {
      return { full_name: name, name: name.split('/')[1], default_branch: 'main', private: true, html_url: `https://${this.host}/${name}`,
        permissions: { admin: false, push: true, pull: true } }
    }
    if (path === 'notifications' && verb === 'GET') {
      return this.notifications.filter(item => item.repo === name && item.login === account.login && Date.parse(item.updatedAt) >= since)
        .map(item => ({ id: item.id, reason: item.reason, unread: true, updated_at: item.updatedAt, repository: { full_name: name },
          subject: { title: item.title, type: item.pr ? 'PullRequest' : 'Issue', url: `https://api.github.com/repos/${name}/${item.pr ? 'pulls' : 'issues'}/${item.number}` } }))
    }
    if ((m = /^issues\/(\d+)$/.exec(path)) && verb === 'GET') return this.issueJson(name, this.thread(repo, Number(m[1])))
    if ((m = /^issues\/(\d+)\/comments$/.exec(path))) {
      const number = Number(m[1])
      if (verb === 'POST') return this.commentJson(name, this.comment(name, number, account.login, String(fields.body ?? '')))
      this.thread(repo, number)
      return repo.comments.filter(comment => comment.number === number && Date.parse(comment.createdAt) >= since).map(comment => this.commentJson(name, comment))
    }
    if ((m = /^pulls\/(\d+)$/.exec(path)) && verb === 'GET') {
      const pull = repo.pulls.find(item => item.number === Number(m![1]))
      if (!pull) throw new HttpError(404, 'Not Found')
      return this.pullJson(name, pull)
    }
    if (/^pulls\/\d+\/(comments|reviews)$/.test(path) && verb === 'GET') return []
    if (/^commits\/[^/]+\/check-runs$/.test(path) && verb === 'GET') return { total_count: 0, check_runs: [] }
    if (/^commits\/[^/]+\/statuses$/.test(path) && verb === 'GET') return []
    if ((m = /^commits\/([^/]+)$/.exec(path)) && verb === 'GET') return { sha: this.sha(repo, decodeURIComponent(m[1]!)) }
    throw new HttpError(404, `Not Found: ${verb} ${path}`)
  }

  private thread(repo: Repo, number: number): Issue | Pull {
    const found = repo.issues.find(item => item.number === number) ?? repo.pulls.find(item => item.number === number)
    if (!found) throw new HttpError(404, 'Not Found')
    return found
  }

  private notify(repoName: string, number: number, pr: boolean, title: string, text: string, author: string): void {
    for (const login of new Set([...text.matchAll(/(?<![\w/])@([A-Za-z0-9][A-Za-z0-9-]{0,38})/g)].map(match => match[1]!))) {
      if (login.toLowerCase() === author.toLowerCase()) continue
      this.notifications.push({ id: String(this.notifications.length + 1), login, repo: repoName, number, pr, title, reason: 'mention', updatedAt: now() })
    }
  }

  private sha(repo: Repo, ref: string): string {
    if (!repo.bare) return '0'.repeat(40)
    const result = spawnSync('git', ['-C', repo.bare, 'rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' })
    if (result.status !== 0) throw new HttpError(404, `No commit found for ${ref}`)
    return result.stdout.trim()
  }

  private issueJson(name: string, item: Issue | Pull): Record<string, unknown> {
    const pr = 'head' in item
    return { id: 100_000 + item.number, number: item.number, title: item.title, body: item.body, user: { login: item.author, type: 'User' },
      state: item.state === 'OPEN' ? 'open' : 'closed', created_at: item.createdAt, updated_at: 'updatedAt' in item ? item.updatedAt : item.createdAt,
      html_url: pr ? this.pullUrl(name, item.number) : this.issueUrl(name, item.number),
      ...(pr ? { pull_request: { url: `https://api.github.com/repos/${name}/pulls/${item.number}` } } : {}) }
  }

  private pullJson(name: string, pull: Pull): Record<string, unknown> {
    return { ...this.issueJson(name, pull), merged: pull.state === 'MERGED', merged_at: null, closed_at: null, draft: false,
      head: { ref: pull.head, sha: this.sha(this.repo(name), `refs/heads/${pull.head}`), repo: { full_name: name } }, base: { ref: pull.base } }
  }

  private commentJson(name: string, comment: Comment): Record<string, unknown> {
    return { id: comment.id, body: comment.body, user: { login: comment.author, type: 'User' }, created_at: comment.createdAt,
      updated_at: comment.createdAt, html_url: `${this.issueUrl(name, comment.number)}#issuecomment-${comment.id}`,
      issue_url: `https://api.github.com/repos/${name}/issues/${comment.number}` }
  }

  private graphql(query: string, fields: Record<string, unknown>): unknown {
    if (!query.includes('closedByPullRequestsReferences')) return { errors: [{ message: 'fake GitHub: unsupported GraphQL query' }] }
    const name = `${String(fields.owner)}/${String(fields.name)}`
    const number = Number(fields.number)
    const repo = this.repos.get(name)
    const issue = repo?.issues.find(item => item.number === number)
    if (!repo || !issue) return { data: { repository: repo ? { issue: null } : null } }
    const pulls = [...this.repos.entries()].flatMap(([repoName, other]) => other.pulls.map(pull => ({ repoName, pull })))
    const node = ({ repoName, pull }: { repoName: string; pull: Pull }) => ({ __typename: 'PullRequest', url: this.pullUrl(repoName, pull.number),
      number: pull.number, author: { login: pull.author }, repository: { nameWithOwner: repoName } })
    const closing = pulls.filter(({ repoName, pull }) => repoName === name && pull.closes.includes(number))
    const crossReferences = pulls.filter(({ pull }) => pull.mentions.includes(number) || pull.closes.includes(number))
    return { data: { repository: { issue: {
      state: issue.state,
      closedByPullRequestsReferences: { nodes: closing.map(node) },
      timelineItems: { nodes: crossReferences.map(item => ({ __typename: 'CrossReferencedEvent', source: node(item) })) },
    } } } }
  }

  private issueCreate(request: Request, account: Account): Result {
    const options = parseFlags(request.args.slice(2))
    const name = options['--repo']
    if (!name) return fail('fake gh: issue create needs --repo')
    const body = options['--body-file'] === '-' ? request.stdin : options['--body'] ?? ''
    const issue = this.openIssue(name, account.login, options['--title'] ?? '', body)
    return { code: 0, stdout: `${this.issueUrl(name, issue.number)}\n`, stderr: '' }
  }

  /** `gh pr create --repo R --head H --base B --title T --body Bd`; links issues closed with a closing keyword in the body. */
  private prCreate(request: Request, account: Account): Result {
    const options = parseFlags(request.args.slice(2))
    const name = options['--repo']
    if (!name) return fail('fake gh: pr create needs --repo (the fake does not read git remotes)')
    const head = options['--head']
    if (!head) return fail('fake gh: pr create needs --head')
    const repo = this.repo(name)
    this.sha(repo, `refs/heads/${head}`)
    const body = options['--body-file'] === '-' ? request.stdin : options['--body'] ?? ''
    const closes = [...body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)].map(match => Number(match[1]))
    const mentions = [...body.matchAll(/#(\d+)/g)].map(match => Number(match[1])).filter(number => !closes.includes(number))
    const pull = this.openPull(name, { title: options['--title'] ?? '', body, author: account.login, head, base: options['--base'] ?? 'main', closes, mentions })
    return { code: 0, stdout: `${this.pullUrl(name, pull.number)}\n`, stderr: '' }
  }
}

const now = () => new Date().toISOString()
const fail = (message: string, code = 1): Result => ({ code, stdout: '', stderr: `${message}\n` })

/** Prints `value` as gh does: JSON, or through `--jq` with raw string output. */
function output(value: unknown, jq: string | undefined): Result {
  const json = JSON.stringify(value)
  if (!jq) return { code: 0, stdout: `${json}\n`, stderr: '' }
  const run = spawnSync('jq', ['-r', jq], { input: json, encoding: 'utf8' })
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr }
}

interface ApiArgs { positional: string[]; fields: Record<string, unknown>; jq?: string; method?: string; include: boolean; paginate: boolean; slurp: boolean }

/** `gh api` flags: -f/--raw-field (string), -F/--field (typed), --jq/-q, -X/--method, -H/--header, --paginate, --slurp, --include. */
function parseApi(args: string[]): ApiArgs {
  const parsed: ApiArgs = { positional: [], fields: {}, include: false, paginate: false, slurp: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const next = () => args[++i] ?? ''
    if (arg === '-f' || arg === '--raw-field') { const [k, ...v] = next().split('='); parsed.fields[k!] = v.join('=') }
    else if (arg === '-F' || arg === '--field') {
      const [k, ...v] = next().split('='); const raw = v.join('=')
      parsed.fields[k!] = /^-?\d+$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw
    } else if (arg === '--jq' || arg === '-q') parsed.jq = next()
    else if (arg === '-X' || arg === '--method') parsed.method = next()
    else if (arg === '-i' || arg === '--include') parsed.include = true
    else if (arg === '--paginate') parsed.paginate = true
    else if (arg === '--slurp') parsed.slurp = true
    else if (arg === '-H' || arg === '--header' || arg === '--hostname' || arg === '--input') next()
    else if (arg.startsWith('-')) { /* another boolean flag */ }
    else parsed.positional.push(arg)
  }
  return parsed
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith('--')) flags[arg] = args[++i] ?? ''
  }
  return flags
}
