/**
 * Spec Buddy end to end, with the real plugin in a real DSH profile and fakes for the model, Slack and GitHub:
 * an @mention becomes a draft, only the requester's approval counts, the issue is filed as Spec Buddy's own account
 * with the agent mention, and a pull request linked to that issue is posted back to the thread once.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { DshHome, freePort, type DshProcess } from '../src/dsh.ts'
import { FakeGitHub } from '../src/fake-github.ts'
import { FakeModel } from '../src/fake-model.ts'
import { FakeSlack, type PostedMessage } from '../src/fake-slack.ts'
import { specBuddyScript } from '../src/spec-buddy-script.ts'
import { waitFor } from '../src/wait.ts'

const REPO = 'acme/widgets'
const AGENT = 'specmill-agent'
const SPEC_BUDDY = 'spec-buddy-bot'
const CHANNEL = 'C0E2E'
const ALICE = 'U0ALICE', BOB = 'U0BOB'

interface Health { [part: string]: unknown; providers?: Record<string, { state: string; detail?: string }>
  summary?: { conversations: number; filed: number; approved: number } }
type Part = { state: string; detail?: string }

const model = new FakeModel(), slack = new FakeSlack(), github = new FakeGitHub()
let home: DshHome
let spec: DshProcess

beforeAll(async () => {
  await Promise.all([model.start(), slack.start(), github.start()])
  model.use(specBuddyScript)
  home = new DshHome({ modelUrl: model.url, githubUrl: github.url })
  const configDir = join(home.dir, 'gh-spec-buddy'), checkout = join(home.dir, 'checkout')
  mkdirSync(configDir, { recursive: true })
  mkdirSync(join(checkout, 'src'), { recursive: true })
  writeFileSync(join(checkout, 'src', 'api.ts'), 'export function handle() {}\n')
  github.signIn(configDir, { login: SPEC_BUDDY, type: 'User' })
  github.repo(REPO)
  const port = await freePort()
  home.profile('spec-buddy', ['spec-buddy'], [
    { id: 'webserver', config: { host: '127.0.0.1', port } },
    { id: 'spec-buddy', config: { stateDir: join(home.dir, 'state', 'spec-buddy'), repoCheckout: checkout,
      github: { repo: REPO, agentLogin: AGENT, configDir }, pullRequests: { intervalSeconds: 60 } } },
    { id: 'spec-buddy-slack', config: { appToken: 'xapp-e2e', botToken: 'xoxb-e2e', channels: [CHANNEL], allowedUsers: [ALICE, BOB],
      apiUrl: slack.apiUrl } },
  ])
  spec = await home.start('spec-buddy', port, '/spec-buddy/api/health')
  await slack.connected()
})

afterAll(async () => {
  await home?.close()
  await Promise.all([model.stop(), slack.stop(), github.stop()])
})

const health = () => spec.get<Health>('/spec-buddy/api/health')
const approvalCard = (root: string) => slack.thread(CHANNEL, root).find(message =>
  message.blocks?.some(block => block.elements?.some(element => element.action_id === 'spec_buddy_approve')))

it('reports every part ready, signed in as its own GitHub account', async () => {
  const report = await waitFor('Spec Buddy health to settle', async () => {
    const value = await health()
    return (value.github as Part | undefined)?.state === 'ready' && value.providers?.slack?.state === 'ready' ? value : undefined
  })
  expect((report.github as Part).detail).toContain(SPEC_BUDDY)
  expect((report.runtime as Part).state).toBe('ready')
})

let root = ''
let card: PostedMessage

it('turns an @mention into a draft in the thread and asks the requester to approve', async () => {
  root = slack.mention(ALICE, CHANNEL, 'we need rate limiting on the public API')
  card = await waitFor('the approval card in the thread', () => approvalCard(root), 90_000)
  const thread = slack.thread(CHANNEL, root).map(message => message.text).join('\n')
  expect(thread).toContain('Add rate limiting to the public API')
  expect(card.blocks?.[0]).toMatchObject({ type: 'section' })
  expect(JSON.stringify(card.blocks)).toContain(`<@${ALICE}>`)
})

it('ignores an approval from anyone but the requester', async () => {
  slack.pressApprove(BOB, card)
  await waitFor('Bob\'s press to be handled', () => slack.thread(CHANNEL, root).length > 0 && slack.acked.size >= 2)
  await new Promise(resolve => setTimeout(resolve, 3_000))
  expect(github.repo(REPO).issues).toHaveLength(0)
})

it('files the approved spec as its own account, mentioning the agent on the last line', async () => {
  slack.pressApprove(ALICE, card)
  const issue = await waitFor('the issue to be filed', () => github.repo(REPO).issues[0], 90_000)
  expect(issue.author).toBe(SPEC_BUDDY)
  expect(issue.title).toBe('Add rate limiting to the public API')
  for (const heading of ['Problem', 'Context', 'Proposal', 'Acceptance criteria', 'Out of scope', 'Affected areas', 'Risks / open questions', 'Test plan']) {
    expect(issue.body).toContain(`## ${heading}`)
  }
  expect(issue.body.trimEnd().split('\n').at(-1)).toBe(`@${AGENT} please implement this issue.`)
  const url = github.issueUrl(REPO, issue.number)
  await waitFor('the issue link in the thread', () => slack.thread(CHANNEL, root).some(message => message.text.includes(`Spec filed: ${url}`)), 30_000)
  expect(github.calls.filter(call => call.args[0] === 'issue').every(call => call.login === SPEC_BUDDY)).toBe(true)
})

it('posts the agent\'s pull request for that issue in the thread exactly once', async () => {
  const issue = github.repo(REPO).issues[0]!
  const other = github.openPull(REPO, { title: 'Unrelated', body: `see #${issue.number}`, author: 'someone-else', head: 'x', base: 'main',
    closes: [], mentions: [issue.number] })
  const pull = github.openPull(REPO, { title: 'Rate limit the public API', body: `Closes #${issue.number}`, author: AGENT, head: 'agent/rate-limit',
    base: 'main', closes: [issue.number], mentions: [] })
  const prUrl = github.pullUrl(REPO, pull.number)
  const relayed = (url: string) => slack.thread(CHANNEL, root).filter(message => message.text.includes(url))
  await waitFor('the pull request link in the thread', () => relayed(prUrl).length > 0, 100_000, 1_000)
  // One more poll must not repeat it, and an unrelated mention by someone else is never posted.
  const polls = () => github.calls.filter(call => call.args[1] === 'graphql').length
  const seen = polls()
  await waitFor('another poll', () => polls() > seen, 100_000, 1_000)
  expect(relayed(prUrl)).toHaveLength(1)
  expect(relayed(github.pullUrl(REPO, other.number))).toHaveLength(0)
  expect(relayed(prUrl)[0]!.text).toContain(github.issueUrl(REPO, issue.number))
  const report = await health()
  expect((report.pullRequests as Part).state).toBe('ready')
  expect(report.summary).toMatchObject({ conversations: 1, filed: 1, approved: 1 })
})
