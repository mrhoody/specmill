/**
 * A fake DeepSeek endpoint. DSH's `dsh-llm-deepseek` adapter speaks the Anthropic Messages API to `$DEEPSEEK_BASE_URL`,
 * so this server answers `POST /v1/messages` with a streamed reply chosen by a script. Every request is recorded.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ToolUse { name: string; input: Record<string, unknown> }
/** One assistant turn: optional text, then optional tool calls. */
export interface Reply { text?: string; tools?: ToolUse[] }

export interface ContentBlock { type: string; text?: string; name?: string; id?: string; tool_use_id?: string; input?: unknown; content?: unknown }
export interface Message { role: 'user' | 'assistant'; content: string | ContentBlock[] }
export interface ModelRequest {
  model: string
  system?: string | { type: string; text: string }[]
  tools?: { name: string }[]
  messages: Message[]
}

/** Decides the reply to a request; return `undefined` to fall back to a plain "OK". */
export type Script = (request: ModelRequest, view: RequestView) => Reply | undefined

/** Helpers over a request, so scripts read like rules. */
export class RequestView {
  constructor(readonly request: ModelRequest) {}
  get systemText(): string {
    const system = this.request.system
    return typeof system === 'string' ? system : (system ?? []).map(block => block.text).join('\n')
  }
  hasTool(name: string): boolean { return (this.request.tools ?? []).some(tool => tool.name === name) }
  /** Every text block of every user message, oldest first. */
  userTexts(): string[] {
    return this.request.messages.filter(message => message.role === 'user').flatMap(message => typeof message.content === 'string'
      ? [message.content] : message.content.filter(block => block.type === 'text').map(block => block.text ?? ''))
  }
  /** The text of the newest user message, or '' when it holds only tool results. */
  lastUserText(): string {
    const last = this.request.messages.at(-1)
    if (!last || last.role !== 'user') return ''
    return typeof last.content === 'string' ? last.content
      : last.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
  }
  /** Tool results in the newest user message, by tool name (resolved through the preceding assistant turn). */
  lastToolResults(): { name: string; content: string }[] {
    const messages = this.request.messages
    const last = messages.at(-1), previous = messages.at(-2)
    if (!last || last.role !== 'user' || typeof last.content === 'string') return []
    const names = new Map<string, string>()
    if (previous && typeof previous.content !== 'string') {
      for (const block of previous.content) if (block.type === 'tool_use' && block.id && block.name) names.set(block.id, block.name)
    }
    return last.content.filter(block => block.type === 'tool_result').map(block => ({
      name: names.get(block.tool_use_id ?? '') ?? '',
      content: typeof block.content === 'string' ? block.content : JSON.stringify(block.content),
    }))
  }
  /** Names of every tool the assistant has called so far in this conversation. */
  calledTools(): string[] {
    return this.request.messages.filter(message => message.role === 'assistant' && typeof message.content !== 'string')
      .flatMap(message => (message.content as ContentBlock[]).filter(block => block.type === 'tool_use').map(block => block.name ?? ''))
  }
}

export class FakeModel {
  readonly requests: ModelRequest[] = []
  private server?: Server
  private script: Script = () => undefined
  private sequence = 0
  url = ''

  /** Replaces the script; requests already answered are unaffected. */
  use(script: Script): void { this.script = script }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => { body += chunk.toString() })
      req.on('end', () => {
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) {
          res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: req.url } }))
          return
        }
        let request: ModelRequest
        try { request = JSON.parse(body) as ModelRequest } catch {
          res.writeHead(400).end()
          return
        }
        this.requests.push(request)
        let reply: Reply
        try { reply = this.script(request, new RequestView(request)) ?? { text: 'OK' } } catch (error) {
          reply = { text: `fake model script failed: ${String(error)}` }
        }
        this.stream(res, request.model, reply)
      })
    })
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => { this.server?.closeAllConnections(); this.server?.close(() => resolve()) ?? resolve() })
  }

  private stream(res: import('node:http').ServerResponse, model: string, reply: Reply): void {
    const id = ++this.sequence
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    send('message_start', { type: 'message_start', message: { id: `msg_fake_${id}`, type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    let index = 0
    if (reply.text) {
      send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: reply.text } })
      send('content_block_stop', { type: 'content_block_stop', index })
      index++
    }
    for (const [n, tool] of (reply.tools ?? []).entries()) {
      send('content_block_start', { type: 'content_block_start', index,
        content_block: { type: 'tool_use', id: `toolu_fake_${id}_${n}`, name: tool.name, input: {} } })
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } })
      send('content_block_stop', { type: 'content_block_stop', index })
      index++
    }
    const stop = reply.tools?.length ? 'tool_use' : 'end_turn'
    send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } })
    send('message_stop', { type: 'message_stop' })
    res.end()
  }
}

/** True for DSH's side call that titles a session; any one-line answer satisfies it. */
export const isTitleRequest = (view: RequestView): boolean => /Create a concise title/.test(view.systemText)
