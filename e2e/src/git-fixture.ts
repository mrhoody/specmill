/** A repository for the agent to work on: a bare repository standing in for GitHub's remote, and a local clone of it. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface GitFixture { bare: string; clone: string }

const IDENTITY = ['-c', 'user.name=Specmill E2E', '-c', 'user.email=e2e@specmill.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false']
export const git = (cwd: string, ...args: string[]): string => execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()

/** Creates `<dir>/remote.git` with one commit on `main`, and `<dir>/clone` tracking it as `origin`. */
export function gitFixture(dir: string): GitFixture {
  const bare = join(dir, 'remote.git'), seed = join(dir, 'seed'), clone = join(dir, 'clone')
  mkdirSync(join(seed, 'src'), { recursive: true })
  git(dir, 'init', '--bare', bare)
  git(seed, 'init')
  writeFileSync(join(seed, 'src', 'api.ts'), 'export function handle(request: unknown): unknown {\n  return request\n}\n')
  writeFileSync(join(seed, 'README.md'), '# widgets\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-m', 'Initial commit')
  git(seed, 'push', bare, 'HEAD:refs/heads/main')
  git(dir, 'clone', bare, clone)
  return { bare, clone }
}
