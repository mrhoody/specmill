/**
 * WP8: relays pull request links back to the thread. It polls each filed issue for linked pull requests with
 * `gh api graphql` under Spec Buddy's own `GH_CONFIG_DIR`, and posts each pull request's link in the originating thread
 * exactly once.
 */
import { createHash } from 'node:crypto'
import { relaySettings, type Config } from './config.ts'
import { ghEnv, spawnRunner, type CommandRunner } from './handoff.ts'
import type { Health, IssueWatch } from './model.ts'
import type { ChatProviders } from './service.ts'
import type { StateStore } from './store.ts'

/** A pull request GitHub links to an issue. `via` says how it is linked. */
export interface LinkedPullRequest {
  url: string
  number: number
  /** `owner/name` of the repository the pull request lives in. */
  repo: string
  author?: string
  /** `closing`: GitHub's own link (a closing keyword or the Development sidebar). `mention`: the pull request references the issue. */
  via: 'closing' | 'mention'
}

/** What one poll learns about an issue. */
export interface IssueLinks {
  closed: boolean
  pulls: LinkedPullRequest[]
}

/** An issue URL's parts, for the GraphQL lookup. */
export interface IssueRef { host: string; owner: string; name: string; number: number }

export function parseIssueUrl(url: string): IssueRef | undefined {
  const match = /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\/?$/.exec(url)
  if (!match) return undefined
  return { host: match[1]!, owner: match[2]!, name: match[3]!, number: Number(match[4]) }
}

/**
 * One query per issue returns its state and both kinds of link: `closedByPullRequestsReferences` (GitHub's linked pull
 * requests, open or closed) and cross-references from pull requests (a pull request that mentions the issue without a
 * closing keyword).
 */
export const LINKED_PULLS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      closedByPullRequestsReferences(first: 50, includeClosedPrs: true) {
        nodes { url number author { login } repository { nameWithOwner } }
      }
      timelineItems(last: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
        nodes {
          __typename
          ... on CrossReferencedEvent { source { __typename ... on PullRequest { url number author { login } repository { nameWithOwner } } } }
          ... on ConnectedEvent { subject { __typename ... on PullRequest { url number author { login } repository { nameWithOwner } } } }
        }
      }
    }
  }
}`

interface PullNode { __typename?: string; url?: string; number?: number; author?: { login?: string } | null; repository?: { nameWithOwner?: string } }

function pullOf(node: PullNode | null | undefined, via: LinkedPullRequest['via']): LinkedPullRequest | undefined {
  if (!node?.url || typeof node.number !== 'number' || !node.repository?.nameWithOwner) return undefined
  if (node.__typename && node.__typename !== 'PullRequest') return undefined
  return { url: node.url, number: node.number, repo: node.repository.nameWithOwner,
    ...(node.author?.login ? { author: node.author.login } : {}), via }
}

/** Parses the GraphQL response; a GraphQL error or a missing issue is a failure worth reporting, not "no pull requests". */
export function parseIssueLinks(stdout: string): IssueLinks {
  const parsed = JSON.parse(stdout) as {
    errors?: { message?: string }[]
    data?: { repository?: { issue?: {
      state?: string
      closedByPullRequestsReferences?: { nodes?: (PullNode | null)[] }
      timelineItems?: { nodes?: ({ __typename?: string; source?: PullNode; subject?: PullNode } | null)[] }
    } | null } | null }
  }
  if (parsed.errors?.length) throw new Error(`GitHub GraphQL error: ${parsed.errors.map(error => error.message ?? '').join('; ')}`)
  const issue = parsed.data?.repository?.issue
  if (!issue) throw new Error('GitHub returned no such issue')
  const found = new Map<string, LinkedPullRequest>()
  for (const node of issue.closedByPullRequestsReferences?.nodes ?? []) {
    const pull = pullOf(node, 'closing')
    if (pull) found.set(pull.url, pull)
  }
  for (const item of issue.timelineItems?.nodes ?? []) {
    // A connected event is the Development sidebar link: as strong as a closing keyword.
    const pull = item?.__typename === 'ConnectedEvent' ? pullOf(item.subject, 'closing') : pullOf(item?.source, 'mention')
    if (pull && (!found.has(pull.url) || pull.via === 'closing')) found.set(pull.url, pull)
  }
  return { closed: issue.state === 'CLOSED', pulls: [...found.values()].sort((a, b) => a.number - b.number) }
}

/** Reads the issue's state and linked pull requests through `gh`, signed in as Spec Buddy; the model never sees it. */
export async function readIssueLinks(run: CommandRunner, configDir: string, issue: IssueRef): Promise<IssueLinks> {
  const args = ['api', 'graphql', ...(issue.host === 'github.com' ? [] : ['--hostname', issue.host]),
    '-f', `query=${LINKED_PULLS_QUERY}`, '-f', `owner=${issue.owner}`, '-f', `name=${issue.name}`, '-F', `number=${issue.number}`]
  const result = await run('gh', args, { env: ghEnv(configDir), timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error(`gh api graphql failed: ${(result.stderr || result.stdout).trim().slice(0, 300) || `exit ${result.code}`}`)
  return parseIssueLinks(result.stdout)
}

const login = (value: string): string => value.toLowerCase().replace(/\[bot\]$/, '')

/**
 * The pull requests worth relaying: only those in `github.repo`; GitHub's own links from anyone, and mentions only when
 * dsh-superagent wrote the pull request, so an unrelated pull request that merely says "see #7" is not announced.
 */
export function relevantPulls(pulls: readonly LinkedPullRequest[], github: Config['github']): LinkedPullRequest[] {
  const repo = github.repo.toLowerCase(), agent = login(github.agentLogin)
  return pulls.filter(pull => pull.repo.toLowerCase() === repo
    && (pull.via === 'closing' || (pull.author !== undefined && login(pull.author) === agent)))
}

/** The thread message for one pull request. */
export function relayText(pull: LinkedPullRequest, issueUrl: string, agentLogin: string): string {
  if (pull.author && login(pull.author) === login(agentLogin)) return `dsh-superagent opened ${pull.url} for ${issueUrl}.`
  return `Pull request ${pull.url}${pull.author ? ` by ${pull.author}` : ''} is linked to ${issueUrl}.`
}

/** The stable reply id of one relay, so the provider never posts the same pull request twice. */
export const relayReplyId = (issueUrl: string, pullUrl: string): string =>
  `pr-link:${createHash('sha256').update(`${issueUrl}\n${pullUrl}`).digest('hex').slice(0, 24)}`

const now = (): string => new Date().toISOString()
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

export interface PullRequestRelayOptions {
  config: Pick<Config, 'github' | 'pullRequests'>
  store: StateStore
  providers: ChatProviders
  /** Aborted on plugin disposal: the loop stops and nothing is written after. */
  signal: AbortSignal
  run?: CommandRunner
  clock?: () => number
  /** Overrides `pullRequests.intervalSeconds`; for tests. */
  intervalMs?: number
  /** Delay before the first poll, so providers can connect first. */
  firstDelayMs?: number
}

/**
 * The polling loop. Every failure (a `gh` error, a provider throw) lands in {@link health} and is retried on the next
 * poll; nothing escapes as an unhandled rejection.
 */
export class PullRequestRelay {
  private healthState: Health
  private timer?: NodeJS.Timeout
  private running?: Promise<void>
  private readonly run: CommandRunner
  private readonly clock: () => number
  constructor(private readonly options: PullRequestRelayOptions) {
    this.run = options.run ?? spawnRunner
    this.clock = options.clock ?? Date.now
    this.healthState = relaySettings(options.config).enabled
      ? { state: 'starting', detail: 'Waiting for the first pull request poll' }
      : { state: 'ready', detail: 'Pull request relay is off' }
  }
  health(): Health { return this.healthState }
  /** Starts the interval loop unless disabled; the abort signal stops it. */
  start(): void {
    const { config, signal } = this.options
    const settings = relaySettings(config)
    if (!settings.enabled || signal.aborted) return
    const interval = this.options.intervalMs ?? settings.intervalSeconds * 1000
    const schedule = (delay: number): void => {
      if (signal.aborted) return
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.poll().finally(() => schedule(interval))
      }, delay)
      this.timer.unref()
    }
    signal.addEventListener('abort', () => { if (this.timer) clearTimeout(this.timer); this.timer = undefined }, { once: true })
    schedule(this.options.firstDelayMs ?? Math.min(interval, 15_000))
  }
  /** One pass over every watched issue. Never rejects; concurrent calls share one pass. */
  poll(): Promise<void> {
    this.running ??= this.pass()
      .catch(error => { if (!this.options.signal.aborted) this.healthState = { state: 'error', detail: message(error), at: now() } })
      .finally(() => { this.running = undefined })
    return this.running
  }
  private get aborted(): boolean { return this.options.signal.aborted }
  private async pass(): Promise<void> {
    if (this.aborted) return
    const { store } = this.options
    // Issues filed before WP8 existed are picked up from their conversation's record.
    for (const record of store.conversations()) if (record.issue) store.watchIssue(record.issue.url, record.key, record.issue.at)
    const watches = store.issueWatches().filter(watch => !watch.done)
    const failures: string[] = []
    let posted = 0
    for (const watch of watches) {
      if (this.aborted) return
      try { posted += await this.check(watch) } catch (error) { failures.push(`${watch.url}: ${message(error)}`) }
    }
    if (this.aborted) return
    const open = store.issueWatches().filter(watch => !watch.done).length
    this.healthState = failures.length
      ? { state: 'error', detail: `${failures.length} of ${watches.length} issue checks failed; retrying next poll. ${failures[0]}`, at: now() }
      : { state: 'ready', detail: `Watching ${open} filed issue${open === 1 ? '' : 's'} for pull requests; ${posted} link${posted === 1 ? '' : 's'} posted this poll`, at: now() }
  }
  /** Checks one issue and relays its new pull requests; returns how many were posted. Throws to retry next poll. */
  private async check(watch: IssueWatch): Promise<number> {
    const { config, store, providers } = this.options
    const finish = (current: IssueWatch, reason: NonNullable<IssueWatch['done']>['reason']): void => {
      store.saveIssueWatch({ ...current, done: { at: now(), reason } })
    }
    const conversation = store.conversation(watch.conversationKey)
    const issue = parseIssueUrl(watch.url)
    if (!conversation || !issue) { finish(watch, 'missing'); return 0 }
    const filed = Date.parse(watch.filedAt)
    if (Number.isFinite(filed) && this.clock() - filed > relaySettings(config).maxAgeDays * 86_400_000) { finish(watch, 'expired'); return 0 }
    // A provider that is not registered or still connecting would read as a gone thread; wait for it instead.
    if (!providers.get(conversation.provider) || providers.providerHealth(conversation.provider)?.state === 'starting') return 0
    const links = await readIssueLinks(this.run, config.github.configDir, issue)
    if (this.aborted) return 0
    const address = { provider: conversation.provider, conversation: conversation.conversation, thread: conversation.thread }
    let current = watch, posted = 0
    for (const pull of relevantPulls(links.pulls, config.github)) {
      if (current.relayed.includes(pull.url)) continue
      const result = await providers.send(address, relayText(pull, watch.url, config.github.agentLogin), relayReplyId(watch.url, pull.url))
      if (this.aborted) return posted
      current = { ...current, relayed: [...current.relayed, pull.url] }
      if (result.status === 'gone') { finish(current, 'gone'); return posted }
      store.saveIssueWatch(current)
      posted++
    }
    // Every relevant pull request is relayed now; a closed issue needs no more polling.
    current = { ...current, lastPolledAt: now() }
    if (links.closed) finish(current, 'closed')
    else store.saveIssueWatch(current)
    return posted
  }
}
