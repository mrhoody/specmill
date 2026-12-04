/**
 * The fake model's part as dsh-superagent. The orchestrator accepts each explicit candidate with orchestrator_route.
 * The worker makes `change` in its ticket directory, commits, pushes `agent/<ticket name>`, opens a pull request that
 * closes the issue, and reports it ready. Each role is told apart by its tools.
 */
import { isTitleRequest, type Reply, type RequestView, type Script } from './fake-model.ts'

export interface Change { path: string; content: string; title: string }

interface Candidate { kind: string; trigger_id: string; strength?: string; text?: string; source_url?: string }

/** Candidate cards in the newest user message: each arrives as its own JSON text block. */
function candidates(view: RequestView): Candidate[] {
  const last = view.request.messages.at(-1)
  if (!last || last.role !== 'user' || typeof last.content === 'string') return []
  return last.content.flatMap(block => {
    if (block.type !== 'text' || !block.text?.startsWith('{')) return []
    try {
      const card = JSON.parse(block.text) as Candidate
      return card.kind === 'candidate' && card.trigger_id ? [card] : []
    } catch { return [] }
  })
}

/**
 * A ticket variable as the worker's instructions list it (`- KEY = "value": description`). superagent documents them in
 * the prompt rather than exporting them to the shell, so a worker reads them there, as a model would.
 */
function variable(view: RequestView, key: string): string {
  const text = [view.systemText, ...view.userTexts()].join('\n')
  const match = new RegExp(`^- ${key} = ("(?:[^"\\\\]|\\\\.)*")`, 'm').exec(text)
  return match ? JSON.parse(match[1]!) as string : ''
}

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 3).join('-') || 'change'

function orchestrator(view: RequestView): Reply {
  if (view.lastToolResults().some(result => result.name === 'orchestrator_route')) return { text: 'Routed.' }
  const explicit = candidates(view).filter(card => card.strength === 'explicit')
  if (!explicit.length) return { text: 'Nothing to route.' }
  return { tools: [{ name: 'orchestrator_route', input: { decisions: explicit.map(card => {
    const title = (card.text ?? 'Requested change').split('\n')[0]!.slice(0, 120)
    return { kind: 'accept', trigger_id: card.trigger_id, title, worktree_name: slug(title),
      acknowledgement: `I will make this change and open a pull request: ${title}.` }
  }) } }] }
}

function worker(view: RequestView, change: Change): Reply {
  const results = view.lastToolResults()
  if (results.some(result => result.name === 'orchestrator_report')) return { text: 'Reported.' }
  const shell = results.find(result => result.name === 'bash')
  if (shell) {
    const url = /https:\/\/github\.com\/[^\s"\\]+\/pull\/(\d+)/.exec(shell.content)
    if (!url) return { tools: [{ name: 'orchestrator_report', input: { state: 'failed', summary: `The pull request was not created: ${shell.content.slice(0, 1500)}` } }] }
    return { tools: [{ name: 'orchestrator_report', input: { state: 'ready', pr_number: Number(url[1]),
      summary: `Opened ${url[0]}: ${change.title}. Added ${change.path}. Tests: none needed for a documentation file.` } }] }
  }
  const issue = variable(view, 'DSH_SUPERAGENT_GITHUB_NUMBER')
  const repository = variable(view, 'DSH_SUPERAGENT_GITHUB_REPOSITORY'), directory = variable(view, 'DSH_SUPERAGENT_DIR')
  const account = variable(view, 'DSH_SUPERAGENT_GITHUB_ACCOUNT') || 'agent'
  const email = variable(view, 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL') || 'agent@specmill.invalid'
  if (!repository || !directory) {
    return { tools: [{ name: 'orchestrator_report', input: { state: 'failed', summary: 'The instructions list no repository or ticket directory.' } }] }
  }
  const script = [
    'set -e',
    `cd ${shellQuote(directory)}`,
    `mkdir -p "$(dirname ${JSON.stringify(change.path)})"`,
    `printf '%s' ${shellQuote(change.content)} > ${JSON.stringify(change.path)}`,
    `git add ${JSON.stringify(change.path)}`,
    `git -c user.name=${shellQuote(account)} -c user.email=${shellQuote(email)} commit -q -m ${shellQuote(change.title)}`,
    'branch=$(git rev-parse --abbrev-ref HEAD)',
    'git push -q origin "HEAD:refs/heads/$branch"',
    `gh pr create --repo ${shellQuote(repository)} --head "$branch" --base main --title ${shellQuote(change.title)} --body ${shellQuote(issue ? `Closes #${issue}` : change.title)}`,
  ].join('\n')
  return { tools: [{ name: 'bash', input: { command: script, description: 'Commit the change and open a pull request' } }] }
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

export function superagentScript(change: Change): Script {
  return (_request, view) => {
    if (isTitleRequest(view)) return { text: change.title }
    if (view.hasTool('orchestrator_route')) return orchestrator(view)
    if (view.hasTool('orchestrator_report')) return worker(view, change)
    return undefined
  }
}
