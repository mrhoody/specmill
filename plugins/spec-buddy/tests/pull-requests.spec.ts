import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Config } from '../src/config.ts'
import type { CommandRunner } from '../src/handoff.ts'
import { parseIssueLinks, parseIssueUrl, PullRequestRelay, relayReplyId, relevantPulls, type LinkedPullRequest }
  from '../src/pull-requests.ts'
import { ChatProviders } from '../src/service.ts'
import { StateStore } from '../src/store.ts'
import { FakeProvider, conversation, tempState } from './helpers.ts'

const ISSUE = 'https://github.com/acme/widgets/issues/7'
const config = Config.parse({ stateDir: '/tmp/state', repoCheckout: '/tmp/repo',
  github: { repo: 'acme/widgets', agentLogin: 'superagent', configDir: '/tmp/gh' } })

let dir: string
let store: StateStore
let cleanup: () => void
beforeEach(() => { const temp = tempState(); dir = temp.dir; store = temp.store; cleanup = temp.cleanup })
afterEach(() => cleanup())

interface PullSpec { number: number; repo?: string; author?: string }
const node = ({ number, repo = 'acme/widgets', author = 'superagent' }: PullSpec) =>
  ({ __typename: 'PullRequest', url: `https://github.com/${repo}/pull/${number}`, number, author: { login: author }, repository: { nameWithOwner: repo } })

/** A fake `gh` that answers the GraphQL lookup from mutable fixture state. */
function fakeGh() {
  const gh = { state: 'OPEN', closing: [] as PullSpec[], mentions: [] as PullSpec[], failure: '' as string, calls: [] as { args: string[]; env: NodeJS.ProcessEnv }[] }
  const run: CommandRunner = async (_command, args, options) => {
    gh.calls.push({ args, env: options.env })
    if (gh.failure) return { stdout: '', stderr: gh.failure, code: 1 }
    return { code: 0, stderr: '', stdout: JSON.stringify({ data: { repository: { issue: {
      state: gh.state,
      closedByPullRequestsReferences: { nodes: gh.closing.map(node) },
      timelineItems: { nodes: gh.mentions.map(pull => ({ __typename: 'CrossReferencedEvent', source: node(pull) })) },
    } } } }) }
  }
  return { gh, run }
}

function fixture(options: { store?: StateStore; signal?: AbortSignal; clock?: () => number } = {}) {
  const current = options.store ?? store
  const provider = new FakeProvider()
  const providers = new ChatProviders(current)
  providers.register(provider)
  const { gh, run } = fakeGh()
  const lifetime = new AbortController()
  const relay = new PullRequestRelay({ config, store: current, providers, run, signal: options.signal ?? lifetime.signal,
    ...(options.clock ? { clock: options.clock } : {}) })
  return { provider, providers, gh, run, relay, lifetime }
}

const filed = (at = new Date().toISOString()) => conversation({ issue: { specId: 'x', url: ISSUE, at } })

describe('linked pull request lookup', () => {
  it('parses issue URLs', () => {
    expect(parseIssueUrl(ISSUE)).toEqual({ host: 'github.com', owner: 'acme', name: 'widgets', number: 7 })
    expect(parseIssueUrl('https://github.com/acme/widgets/pull/7')).toBeUndefined()
  })
  it('merges closing references, sidebar links, and mentions, and reports GraphQL errors', () => {
    const links = parseIssueLinks(JSON.stringify({ data: { repository: { issue: { state: 'CLOSED',
      closedByPullRequestsReferences: { nodes: [node({ number: 9 })] },
      timelineItems: { nodes: [
        { __typename: 'CrossReferencedEvent', source: node({ number: 9 }) },
        { __typename: 'CrossReferencedEvent', source: node({ number: 8, author: 'ada' }) },
        { __typename: 'CrossReferencedEvent', source: { __typename: 'Issue' } },
        { __typename: 'ConnectedEvent', subject: node({ number: 10, author: 'ada' }) },
      ] } } } } }))
    expect(links.closed).toBe(true)
    expect(links.pulls.map(pull => [pull.number, pull.via])).toEqual([[8, 'mention'], [9, 'closing'], [10, 'closing']])
    expect(() => parseIssueLinks(JSON.stringify({ errors: [{ message: 'Bad credentials' }] }))).toThrow('Bad credentials')
    expect(() => parseIssueLinks(JSON.stringify({ data: { repository: { issue: null } } }))).toThrow('no such issue')
  })
  it('keeps only pull requests in github.repo, and mentions only from the agent', () => {
    const pull = (number: number, repo: string, author: string, via: LinkedPullRequest['via']): LinkedPullRequest =>
      ({ url: `https://github.com/${repo}/pull/${number}`, number, repo, author, via })
    expect(relevantPulls([pull(1, 'acme/widgets', 'superagent', 'mention'), pull(2, 'acme/widgets', 'ada', 'mention'),
      pull(3, 'acme/widgets', 'ada', 'closing'), pull(4, 'other/fork', 'superagent', 'closing'),
      pull(5, 'Acme/Widgets', 'superagent[bot]', 'mention')], config.github).map(item => item.number)).toEqual([1, 3, 5])
  })
  it('defaults the relay config and lets it be turned off', () => {
    expect(config.pullRequests).toEqual({ enabled: true, intervalSeconds: 300, maxAgeDays: 30 })
    expect(Config.parse({ ...config, pullRequests: { enabled: false } }).pullRequests.enabled).toBe(false)
    expect(() => Config.parse({ ...config, pullRequests: { intervalSeconds: 5 } })).toThrow()
  })
})

describe('pull request relay', () => {
  it('posts a linked pull request once, and a repeat poll posts nothing', async () => {
    store.saveConversation(filed())
    const { provider, gh, relay } = fixture()
    gh.mentions = [{ number: 12 }]
    await relay.poll()
    expect(provider.sent).toEqual([{ address: { provider: 'fake', conversation: 'C1', thread: 'T1' },
      text: `dsh-superagent opened https://github.com/acme/widgets/pull/12 for ${ISSUE}.`, replyId: relayReplyId(ISSUE, 'https://github.com/acme/widgets/pull/12') }])
    expect(gh.calls[0]?.args.slice(0, 2)).toEqual(['api', 'graphql'])
    expect(gh.calls[0]?.args).toContain('owner=acme')
    expect(gh.calls[0]?.args).toContain('number=7')
    expect(gh.calls[0]?.env.GH_CONFIG_DIR).toBe('/tmp/gh')
    expect(gh.calls[0]?.env.GH_TOKEN).toBeUndefined()
    await relay.poll()
    expect(provider.sent).toHaveLength(1)
    expect(relay.health()).toMatchObject({ state: 'ready' })
    expect(store.issueWatch(ISSUE)?.relayed).toEqual(['https://github.com/acme/widgets/pull/12'])
  })
  it('does not repost after a restart, and posts only pull requests that appear later', async () => {
    store.saveConversation(filed())
    const first = fixture()
    first.gh.closing = [{ number: 12 }]
    await first.relay.poll()
    expect(first.provider.sent).toHaveLength(1)
    // A new process: a fresh store read from disk, a fresh provider with no memory, and fresh receipts lookups.
    const second = fixture({ store: new StateStore(dir) })
    second.gh.closing = [{ number: 12 }, { number: 13, author: 'ada' }]
    await second.relay.poll()
    expect(second.provider.sent.map(sent => sent.text)).toEqual([
      `Pull request https://github.com/acme/widgets/pull/13 by ada is linked to ${ISSUE}.`])
  })
  it('ignores pull requests from other repositories', async () => {
    store.saveConversation(filed())
    const { provider, gh, relay } = fixture()
    gh.closing = [{ number: 3, repo: 'someone/fork' }]
    gh.mentions = [{ number: 4, repo: 'acme/other' }]
    await relay.poll()
    expect(provider.sent).toHaveLength(0)
    expect(store.issueWatch(ISSUE)?.relayed).toEqual([])
  })
  it('stops watching once the issue is closed and every pull request is relayed', async () => {
    store.saveConversation(filed())
    const { provider, gh, relay } = fixture()
    gh.state = 'CLOSED'
    gh.closing = [{ number: 12 }]
    await relay.poll()
    expect(provider.sent).toHaveLength(1)
    expect(store.issueWatch(ISSUE)?.done?.reason).toBe('closed')
    await relay.poll()
    expect(gh.calls).toHaveLength(1)
  })
  it('stops watching an issue past the age cap without calling gh', async () => {
    store.saveConversation(filed('2026-01-01T00:00:00.000Z'))
    const { gh, relay } = fixture({ clock: () => Date.parse('2026-03-01T00:00:00.000Z') })
    await relay.poll()
    expect(gh.calls).toHaveLength(0)
    expect(store.issueWatch(ISSUE)?.done?.reason).toBe('expired')
  })
  it('treats a gone thread as final, and retries a provider throw on the next poll', async () => {
    store.saveConversation(filed())
    const { provider, gh, relay } = fixture()
    gh.closing = [{ number: 12 }]
    provider.failure = new Error('Slack is down')
    await relay.poll()
    expect(relay.health()).toMatchObject({ state: 'error', detail: expect.stringContaining('Slack is down') })
    expect(store.issueWatch(ISSUE)?.relayed).toEqual([])
    provider.failure = undefined
    await relay.poll()
    expect(provider.sent).toHaveLength(1)
    expect(relay.health()).toMatchObject({ state: 'ready' })

    const other = 'https://github.com/acme/widgets/issues/8'
    store.saveConversation(conversation({ key: 'fake:C1:T2', thread: 'T2', issue: { specId: 'y', url: other, at: new Date().toISOString() } }))
    provider.result = { status: 'gone' }
    await relay.poll()
    expect(store.issueWatch(other)).toMatchObject({ relayed: ['https://github.com/acme/widgets/pull/12'], done: { reason: 'gone' } })
    const calls = gh.calls.length
    await relay.poll()
    expect(gh.calls.length).toBe(calls + 1) // only issue 7 is still polled
  })
  it('reports a gh failure in health and keeps polling', async () => {
    store.saveConversation(filed())
    const { provider, gh, relay } = fixture()
    gh.failure = 'HTTP 502: Bad Gateway'
    await expect(relay.poll()).resolves.toBeUndefined()
    expect(relay.health()).toMatchObject({ state: 'error', detail: expect.stringContaining('Bad Gateway') })
    gh.failure = ''
    gh.closing = [{ number: 12 }]
    await relay.poll()
    expect(provider.sent).toHaveLength(1)
    expect(relay.health()).toMatchObject({ state: 'ready' })
  })
  it('watches an issue from the moment it is recorded, even after the conversation files another', async () => {
    store.saveConversation(conversation())
    store.watchIssue(ISSUE, 'fake:C1:T1', new Date().toISOString())
    store.saveConversation(conversation({ issue: { specId: 'z', url: 'https://github.com/acme/widgets/issues/9', at: new Date().toISOString() } }))
    const { gh, relay } = fixture()
    await relay.poll()
    expect(gh.calls.map(call => call.args.find(arg => arg.startsWith('number=')))).toEqual(['number=7', 'number=9'])
  })
  it('polls on its interval and stops when the plugin is disposed', async () => {
    store.saveConversation(filed())
    const lifetime = new AbortController()
    const provider = new FakeProvider()
    const providers = new ChatProviders(store)
    providers.register(provider)
    const { gh, run } = fakeGh()
    const relay = new PullRequestRelay({ config, store, providers, run, signal: lifetime.signal, intervalMs: 5, firstDelayMs: 0 })
    relay.start()
    await expect.poll(() => gh.calls.length).toBeGreaterThanOrEqual(2)
    lifetime.abort()
    await new Promise(resolve => setTimeout(resolve, 20))
    const after = gh.calls.length
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(gh.calls.length).toBe(after)
  })
  it('does nothing when turned off', async () => {
    const lifetime = new AbortController()
    const providers = new ChatProviders(store)
    const { gh, run } = fakeGh()
    const relay = new PullRequestRelay({ config: { ...config, pullRequests: { ...config.pullRequests, enabled: false } }, store, providers,
      run, signal: lifetime.signal, intervalMs: 1, firstDelayMs: 0 })
    relay.start()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(gh.calls).toHaveLength(0)
    expect(relay.health()).toMatchObject({ state: 'ready', detail: 'Pull request relay is off' })
  })
})
