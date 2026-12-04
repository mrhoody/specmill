/**
 * Runs Specmill's DSH profiles for a test: a throwaway `DSH_HOME`, profiles made from the shipped web template with
 * Specmill's plugins linked in, and processes started on loopback against the fakes.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GH_BIN_DIR } from './fake-github.ts'
import { waitFor } from './wait.ts'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DSH_BIN = join(ROOT, 'dsh', 'node_modules', '.bin')

/** Endpoints of the fakes, passed to every DSH process. */
export interface Fakes { modelUrl: string; githubUrl: string }

export class DshHome {
  readonly dir = mkdtempSync(join(process.env.SPECMILL_E2E_TMP ?? tmpdir(), 'specmill-e2e-'))
  readonly home = join(this.dir, 'dsh')
  private readonly running: DshProcess[] = []

  constructor(private readonly fakes: Fakes) { mkdirSync(this.home, { recursive: true }) }

  /** The environment of every `dsh` call: the fake `gh` first on PATH, the fake model, no real credentials. */
  env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN']) delete env[key]
    return { ...env, DSH_HOME: this.home, PATH: `${GH_BIN_DIR}:${DSH_BIN}:${process.env.PATH ?? ''}`,
      DEEPSEEK_API_KEY: 'sk-specmill-e2e', DEEPSEEK_BASE_URL: this.fakes.modelUrl, FAKE_GITHUB_URL: this.fakes.githubUrl,
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...extra }
  }

  /**
   * Creates `name` from the shipped web template, links `plugins` (folders under `plugins/`) into it, and writes its
   * user patch. JSON is valid YAML, so the patch is written as JSON.
   */
  profile(name: string, plugins: string[], patch: unknown[]): string {
    this.dsh([name, '--from-default-profile', 'web', '--dump-config'])
    for (const plugin of plugins) this.dsh(['plugin', '--profile', name, 'add', `link:${join(ROOT, 'plugins', plugin)}`])
    const dir = join(this.home, 'profiles', name)
    writeFileSync(join(dir, 'cordis.patch.yml'), `${JSON.stringify(patch, null, 2)}\n`)
    return dir
  }

  /** Starts a profile and waits until `healthPath` on `port` answers. */
  async start(name: string, port: number, healthPath: string, options: { env?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<DshProcess> {
    const process_ = new DshProcess(name, port, join(this.dir, `${name}.log`), spawn('dsh', ['--profile', name, '--no-open'],
      { env: this.env(options.env), cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true }), options.headers ?? {})
    this.running.push(process_)
    await waitFor(`${name} to answer ${healthPath} (log: ${process_.logFile})`, async () => {
      if (process_.exited) throw new Error(`${name} exited: ${process_.tail()}`)
      const response = await fetch(`http://127.0.0.1:${port}${healthPath}`, { headers: options.headers ?? {} })
      return response.ok
    }, 90_000, 500)
    return process_
  }

  async close(): Promise<void> {
    await Promise.all(this.running.map(running => running.stop()))
    if (!process.env.SPECMILL_E2E_KEEP) rmSync(this.dir, { recursive: true, force: true })
  }

  private dsh(args: string[]): void {
    const result = spawnSync('dsh', args, { env: this.env(), cwd: ROOT, encoding: 'utf8', timeout: 120_000 })
    if (result.status !== 0) throw new Error(`dsh ${args.join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`)
  }
}

export class DshProcess {
  exited = false
  constructor(readonly name: string, readonly port: number, readonly logFile: string, private readonly child: ChildProcess,
    private readonly headers: Record<string, string> = {}) {
    const log = createWriteStream(logFile)
    child.stdout?.pipe(log)
    child.stderr?.pipe(log)
    child.once('exit', () => { this.exited = true })
  }
  /** GETs a JSON path on the profile's web server. */
  async get<T = unknown>(path: string): Promise<T> { return await this.request<T>('GET', path) }
  /** Sends a JSON request to the profile's web server with its required headers; a non-2xx answer throws with the body. */
  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${this.port}${path}`, { method,
      headers: { ...this.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}: ${text.slice(0, 500)}`)
    return (text ? JSON.parse(text) : undefined) as T
  }
  /** The end of the log, for failure messages. */
  tail(lines = 40): string {
    try { return readFileSync(this.logFile, 'utf8').split('\n').slice(-lines).join('\n') } catch { return '' }
  }
  /** Stops the process group (DSH and anything it spawned), escalating to SIGKILL. */
  async stop(): Promise<void> {
    if (this.exited || this.child.pid === undefined) return
    const group = -this.child.pid
    try { process.kill(group, 'SIGTERM') } catch { return }
    const deadline = Date.now() + 15_000
    while (!this.exited && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
    if (!this.exited) try { process.kill(group, 'SIGKILL') } catch { /* already gone */ }
  }
}

/** A free loopback port, so parallel runs on one machine don't collide. */
export async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return await new Promise((resolve_, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolve_(typeof address === 'object' && address ? address.port : 0))
    })
  })
}
