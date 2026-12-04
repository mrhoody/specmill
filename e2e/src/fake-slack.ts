/**
 * A fake Slack: the Web API methods Spec Buddy's provider calls (`auth.test`, `chat.postMessage`, and Socket Mode's
 * `apps.connections.open`) plus a Socket Mode websocket the test drives to deliver mentions and button presses.
 */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { waitFor } from './wait.ts'

export const BOT_USER = 'UBOT0SPEC'
export const TEAM_DOMAIN = 'specmill-e2e'

export interface PostedMessage {
  channel: string
  ts: string
  thread_ts?: string
  text: string
  blocks?: { type: string; elements?: { action_id?: string; value?: string }[] }[]
}

export class FakeSlack {
  readonly posted: PostedMessage[] = []
  readonly acked = new Set<string>()
  readonly calls: string[] = []
  private server?: Server
  private sockets = new WebSocketServer({ noServer: true })
  private socket?: WebSocket
  private clock = 1_800_000_000
  private pinger?: NodeJS.Timeout
  /** The Web API root, ending in `/api/`, for `slackApiUrl`. */
  apiUrl = ''

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.web(req).then(body => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))) })
    this.server.on('upgrade', (req, socket, head) => {
      this.sockets.handleUpgrade(req, socket, head, ws => {
        this.socket?.close()
        this.socket = ws
        ws.on('message', data => {
          try {
            const message = JSON.parse(data.toString()) as { envelope_id?: string }
            if (message.envelope_id) this.acked.add(message.envelope_id)
          } catch { /* not JSON: ignore */ }
        })
        ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0SPECBUDDY' },
          debug_info: { host: 'fake-slack', build_number: 1, approximate_connection_time: 3600 } }))
      })
    })
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    this.apiUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/`
    // Slack's server pings every connection; the client drops a connection that stays silent too long.
    this.pinger = setInterval(() => { this.socket?.ping() }, 5_000)
  }

  async stop(): Promise<void> {
    clearInterval(this.pinger)
    this.socket?.terminate()
    this.sockets.close()
    await new Promise<void>(resolve => { this.server?.closeAllConnections(); this.server?.close(() => resolve()) ?? resolve() })
  }

  /** Waits until Spec Buddy holds an open Socket Mode connection. */
  async connected(timeoutMs = 60_000): Promise<void> {
    await waitFor('a Socket Mode connection', () => this.socket?.readyState === 1, timeoutMs)
  }

  /** A new Slack message timestamp, increasing like Slack's. */
  nextTs(): string { return `${++this.clock}.000100` }

  /** Delivers an `app_mention` from `user` in `channel`; returns the message ts (the thread root when not in a thread). */
  mention(user: string, channel: string, text: string, threadTs?: string): string {
    const ts = this.nextTs()
    this.envelope('events_api', { type: 'event_callback', team_id: 'T0E2E', api_app_id: 'A0SPECBUDDY', event_id: `Ev${randomUUID().slice(0, 8)}`,
      event_time: Math.floor(Date.now() / 1000), event: { type: 'app_mention', user, channel, text: `<@${BOT_USER}> ${text}`, ts,
        event_ts: ts, ...(threadTs ? { thread_ts: threadTs } : {}) } })
    return ts
  }

  /** Presses the Approve spec button on `card`, as `user`. */
  pressApprove(user: string, card: PostedMessage): void {
    const value = card.blocks?.flatMap(block => block.elements ?? []).find(element => element.action_id === 'spec_buddy_approve')?.value
    if (!value) throw new Error('the message has no Approve spec button')
    this.envelope('interactive', { type: 'block_actions', team: { id: 'T0E2E' }, user: { id: user, name: user.toLowerCase() },
      channel: { id: card.channel }, message: { ts: card.ts, ...(card.thread_ts ? { thread_ts: card.thread_ts } : {}) },
      actions: [{ type: 'button', action_id: 'spec_buddy_approve', block_id: 'spec_buddy_approval', value }] })
  }

  /** Messages posted in one thread, oldest first. */
  thread(channel: string, threadTs: string): PostedMessage[] {
    return this.posted.filter(message => message.channel === channel && message.thread_ts === threadTs)
  }

  private envelope(type: string, payload: unknown): void {
    if (this.socket?.readyState !== 1) throw new Error('Spec Buddy is not connected over Socket Mode')
    this.socket.send(JSON.stringify({ envelope_id: randomUUID(), type, payload, accepts_response_payload: false, retry_attempt: 0, retry_reason: '' }))
  }

  private async web(req: IncomingMessage): Promise<Record<string, unknown>> {
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    const method = (req.url ?? '').replace(/^\/api\//, '').replace(/\?.*$/, '')
    this.calls.push(method)
    const args = parseArgs(raw, req.headers['content-type'] ?? '')
    switch (method) {
      case 'auth.test':
        return { ok: true, url: `https://${TEAM_DOMAIN}.slack.com/`, team: 'Specmill E2E', team_id: 'T0E2E', user: 'spec-buddy', user_id: BOT_USER,
          bot_id: 'B0SPECBUDDY' }
      case 'apps.connections.open':
        return { ok: true, url: `ws://${req.headers.host}/link/?ticket=${randomUUID()}` }
      case 'chat.postMessage': {
        const channel = String(args.channel ?? '')
        if (!channel) return { ok: false, error: 'channel_not_found' }
        const message: PostedMessage = { channel, ts: this.nextTs(), text: String(args.text ?? ''),
          ...(args.thread_ts ? { thread_ts: String(args.thread_ts) } : {}),
          ...(args.blocks ? { blocks: (typeof args.blocks === 'string' ? JSON.parse(args.blocks) : args.blocks) as PostedMessage['blocks'] } : {}) }
        this.posted.push(message)
        return { ok: true, channel, ts: message.ts, message: { text: message.text, ts: message.ts } }
      }
      default:
        return { ok: false, error: 'unknown_method' }
    }
  }
}

/** The Web API client sends form-encoded bodies (objects JSON-encoded inside) or JSON. */
function parseArgs(raw: string, contentType: string): Record<string, unknown> {
  if (!raw) return {}
  if (contentType.includes('application/json')) return JSON.parse(raw) as Record<string, unknown>
  return Object.fromEntries(new URLSearchParams(raw))
}
