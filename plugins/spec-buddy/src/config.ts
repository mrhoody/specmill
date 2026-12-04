/** The core plugin's configuration: where state lives, the repository to spec, and the GitHub account that files issues. */
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const absolute = (label: string) => z.string().min(1).refine(isAbsolute, { message: `${label} must be an absolute path` })
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

export const GithubConfig = z.object({
  /** `owner/name` of the repository whose issues spec-buddy files. */
  repo: z.string().regex(REPOSITORY, { message: 'github.repo must be owner/name' }),
  /** dsh-superagent's own GitHub login, mentioned on the final line of every filed issue. */
  agentLogin: z.string().regex(LOGIN, { message: 'github.agentLogin must be a GitHub login' }),
  /** The `GH_CONFIG_DIR` holding spec-buddy's own machine-user login. */
  configDir: absolute('github.configDir'),
}).strict()

/** WP8: polling filed issues for linked pull requests and posting each one's link once in the originating thread. */
export const PullRequestRelayConfig = z.object({
  /** Set to `false` to stop polling; issues filed meanwhile are still tracked and picked up when it is turned back on. */
  enabled: z.boolean().default(true),
  /** Seconds between polls. Each poll runs one `gh api graphql` call per watched issue. */
  intervalSeconds: z.number().int().min(60).max(86_400).default(300),
  /** Stop watching an issue this many days after it was filed, even if it is still open. */
  maxAgeDays: z.number().int().min(1).max(365).default(30),
}).strict()

export type PullRequestRelayConfig = z.infer<typeof PullRequestRelayConfig>

export const Config = z.object({
  /** Absolute directory that holds the state file and the process lock. */
  stateDir: absolute('stateDir'),
  github: GithubConfig,
  /** A read-only local clone of `github.repo` that Spec Buddy sessions read. */
  repoCheckout: absolute('repoCheckout'),
  /** Optional `provider/model` selection; the profile default is used when omitted. */
  model: z.string().min(1).optional(),
  /** Relaying linked pull requests back to the thread; on by default, every 5 minutes, for 30 days per issue. */
  pullRequests: PullRequestRelayConfig.prefault({}),
}).strict()

/** The parsed configuration. `pullRequests` is always present after parsing; code built by hand may omit it for the defaults. */
export type Config = Omit<z.infer<typeof Config>, 'pullRequests'> & { pullRequests?: PullRequestRelayConfig }

/** The pull request relay settings, with defaults for a hand-built config that omits them. */
export const relaySettings = (config: Pick<Config, 'pullRequests'>): PullRequestRelayConfig =>
  config.pullRequests ?? PullRequestRelayConfig.parse({})

/** Split an optional `provider/model` selection. */
export function modelSelection(model: string | undefined): { provider: string; model: string } | undefined {
  if (!model) return undefined
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return undefined
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) }
}
