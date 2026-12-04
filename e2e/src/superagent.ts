/** Configures a running dsh-superagent profile through its management API, as an operator would in the panel. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DshProcess } from './dsh.ts'
import { GH_BIN } from './fake-github.ts'
import { waitFor } from './wait.ts'

export const ORCHESTRATOR_HEADERS = { 'x-orchestrator-request': '1' }
const API = '/orchestrator/api'

interface Block<T = Record<string, unknown>> { value: T; revision: number }
interface Settings {
  blocks: { policy: Block<{ rules: unknown[]; sources?: Record<string, Record<string, unknown>> }>; eval: Block; executor: Block }
  sources: { id: string; revision: number }[]
}
export interface State {
  setup: { problem: unknown; accounts?: { repository: string; agent: string } }
  health: Record<string, { state: string; detail?: string }>
}
export interface Ticket { id: string; title: string; state: string; action?: string; strength?: string; summary?: string; directory?: string
  threads?: { key: string; url?: string }[] }

/** Writes the agent's CLI: the fake `gh`, signed in as `login`. */
export function agentCli(dir: string, login: string): string {
  const cli = join(dir, 'gh-agent')
  writeFileSync(cli, `#!/bin/sh\nFAKE_GH_LOGIN=${login} exec ${GH_BIN} "$@"\n`, { mode: 0o755 })
  return cli
}

/** Prepare command: a worktree of `clone` on a new `agent/<ticket name>` branch from the remote's main. */
export const worktreePrepare = (clone: string): string =>
  `git -C '${clone}' fetch --quiet origin main && git -C '${clone}' worktree add --quiet -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" origin/main`

export async function configureSuperagent(service: DshProcess, options: { repository: string; cli: string; allowed: string[]; directory: string; prepare: string }): Promise<void> {
  const settings = await service.get<Settings>(`${API}/settings`)
  const github = settings.sources.find(source => source.id === 'github')
  if (!github) throw new Error('superagent has no GitHub Source')
  // Saving the repository and CLI checks them, then restarts dsh-superagent; the API is briefly unavailable.
  await service.request('PUT', `${API}/settings/source:github`, { value: { enabled: true, config: { repository: options.repository, cli: options.cli } },
    revision: github.revision })
  await waitFor('superagent setup to resolve the repository and account', async () => {
    const state = await service.get<State>(`${API}/state`)
    return state.setup.problem === null && state.setup.accounts?.repository === options.repository
  }, 60_000, 500)
  const fresh = await service.get<Settings>(`${API}/settings`)
  const policy = fresh.blocks.policy
  await service.request('PUT', `${API}/settings/policy`, { revision: policy.revision, value: { ...policy.value,
    sources: { ...policy.value.sources, github: { ...policy.value.sources?.github, allowed: options.allowed.map(id => ({ id })) } } } })
  const executor = fresh.blocks.executor
  await service.request('PUT', `${API}/settings/executor`, { revision: executor.revision,
    value: { ...executor.value, directory: options.directory, prepare: options.prepare } })
  await waitFor('the GitHub Source to poll', async () => (await service.get<State>(`${API}/state`)).health.github?.state === 'ready', 60_000, 500)
}

export const tickets = async (service: DshProcess): Promise<Ticket[]> => (await service.get<{ items: Ticket[] }>(`${API}/tickets`)).items
