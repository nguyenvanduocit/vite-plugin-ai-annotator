// One bridge session: owned by a side panel (its secret), reachable by agents
// through its link. An agent call becomes a Command on the panel's Subscribe
// stream; the panel's Complete resolves it. State lives in memory except
// screenshots, which go to this object's SQLite storage.

import { DurableObject } from 'cloudflare:workers'
import { create } from '@bufbuild/protobuf'
import { Code, ConnectError, createConnectRouter, type HandlerContext } from '@connectrpc/connect'
import { createFetchHandler } from '@connectrpc/connect/protocol'
import {
  AgentService,
  CommandSchema,
  PanelService,
  type Command,
  type CompleteRequest,
  type Snip,
} from '../../gen/annotator/v1/bridge_pb'
import { renderGuide } from './guide'
import { bearer, parseToken, randomSecret, sameSecret } from './token'
import type { Env } from './index'

type Outcome = CompleteRequest['result']
type Action = Command['action']

/** How long an agent waits for the panel to answer one command. */
const COMMAND_TIMEOUT_MS = 60_000
/** How long a session survives without a panel stream (reloads, network blips). */
const DETACHED_GRACE_MS = 60_000
/** Below common proxy idle timeouts, so a quiet stream stays open. */
const KEEPALIVE_MS = 20_000
/** Screenshots kept per session; older ones stop resolving. */
const MAX_SHOTS = 50
/** SQLite rows hold at most 2 MB; screenshots are split into chunks below that. */
const CHUNK_BYTES = 1_500_000

/** Commands waiting for the panel's Subscribe stream. */
class CommandQueue {
  private readonly items: Command[] = []
  private wake: (() => void) | undefined
  private closed = false

  push(command: Command): void {
    this.items.push(command)
    this.wake?.()
  }

  close(): void {
    this.closed = true
    this.wake?.()
  }

  /** The next command, `'idle'` after `timeoutMs` without one, `'closed'` once closed or aborted. */
  async next(timeoutMs: number, signal: AbortSignal): Promise<Command | 'idle' | 'closed'> {
    if (this.items.length === 0 && !this.closed && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs)
        const done = (): void => {
          clearTimeout(timer)
          signal.removeEventListener('abort', done)
          this.wake = undefined
          resolve()
        }
        this.wake = done
        signal.addEventListener('abort', done)
      })
    }
    if (this.closed || signal.aborted) return 'closed'
    return this.items.shift() ?? 'idle'
  }
}

interface Waiter {
  resolve(outcome: Outcome): void
  reject(error: ConnectError): void
}

function wrongOutcome(): ConnectError {
  return new ConnectError('the side panel answered with a result for a different command', Code.Internal)
}

export class SessionObject extends DurableObject<Env> {
  private panelSecret: string | undefined
  private linkSecret: string | undefined
  private snips: Snip[] = []
  private panel: { queue: CommandQueue; generation: number } | undefined
  private generation = 0
  private readonly pending = new Map<string, Waiter>()
  private nextId = 0
  private origin = ''
  private readonly handlers: Map<string, (request: Request) => Promise<Response>>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS shot_chunks (
      shot TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY (shot, seq))`)

    const router = createConnectRouter()
    router.service(PanelService, {
      openSession: () => this.open(),
      subscribe: (_request, context) => this.subscribe(context),
      complete: (request, context) => {
        this.authorizePanel(context)
        const waiter = this.pending.get(request.commandId)
        if (!waiter) throw new ConnectError('no pending command with that id', Code.NotFound)
        this.pending.delete(request.commandId)
        waiter.resolve(request.result)
        return {}
      },
      putSnips: (request, context) => {
        this.authorizePanel(context)
        this.snips = request.snips
        return {}
      },
      rotateLink: (_request, context) => {
        this.authorizePanel(context)
        this.linkSecret = randomSecret()
        return { link: this.linkUrl() }
      },
    })
    router.service(AgentService, {
      getSession: (_request, context) => {
        this.authorizeAgent(context)
        return { panelConnected: this.panel !== undefined, snips: this.snips }
      },
      listTabs: async (request, context) => {
        this.authorizeAgent(context)
        const outcome = await this.dispatch({ case: 'listTabs', value: request })
        if (outcome.case !== 'listTabs') throw wrongOutcome()
        return outcome.value
      },
      openTab: async (request, context) => {
        this.authorizeAgent(context)
        const outcome = await this.dispatch({ case: 'openTab', value: request })
        if (outcome.case !== 'openTab') throw wrongOutcome()
        return outcome.value
      },
      cdp: async (request, context) => {
        this.authorizeAgent(context)
        if (!request.method) throw new ConnectError('method is required, e.g. Runtime.evaluate', Code.InvalidArgument)
        if (request.paramsJson && !isJsonObject(request.paramsJson)) {
          throw new ConnectError('paramsJson must be a JSON object encoded as a string', Code.InvalidArgument)
        }
        const outcome = await this.dispatch({ case: 'cdp', value: request })
        if (outcome.case !== 'cdp') throw wrongOutcome()
        return outcome.value
      },
      screenshot: async (request, context) => {
        this.authorizeAgent(context)
        const outcome = await this.dispatch({ case: 'screenshot', value: request })
        if (outcome.case !== 'screenshot') throw wrongOutcome()
        const id = this.storeShot(outcome.value.png)
        return { url: `${this.linkUrl()}/shots/${id}.png`, width: outcome.value.width, height: outcome.value.height }
      },
    })
    this.handlers = new Map(router.handlers.map((handler) => [handler.requestPath, createFetchHandler(handler)]))
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    this.origin = url.origin

    const rpc = this.handlers.get(url.pathname)
    if (rpc) return rpc(request)

    const [, link, shot] = /^\/s\/([^/]+)(?:\/shots\/([0-9a-f]+)\.png)?$/.exec(url.pathname) ?? []
    const token = link ? parseToken(link) : undefined
    if (!token || !this.linkSecret || !sameSecret(token.secret, this.linkSecret)) {
      return new Response('unknown or revoked link', { status: 404 })
    }
    if (!shot) return new Response(renderGuide(this.origin, link ?? ''), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
    const png = this.readShot(shot)
    return png ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : new Response('unknown screenshot', { status: 404 })
  }

  override async alarm(): Promise<void> {
    if (this.panel) return
    // Gone past the grace, or this object restarted and lost the session.
    this.panelSecret = undefined
    this.linkSecret = undefined
    this.snips = []
    await this.ctx.storage.deleteAll()
  }

  private open(): { panelSecret: string; link: string } {
    if (this.panelSecret) throw new ConnectError('session already open', Code.AlreadyExists)
    this.panelSecret = randomSecret()
    this.linkSecret = randomSecret()
    this.detached()
    return { panelSecret: `${this.ctx.id.toString()}.${this.panelSecret}`, link: this.linkUrl() }
  }

  private linkUrl(): string {
    return `${this.origin}/s/${this.ctx.id.toString()}.${this.linkSecret ?? ''}`
  }

  private authorizePanel(context: HandlerContext): void {
    const token = bearer(context.requestHeader)
    if (!token || !this.panelSecret || !sameSecret(token.secret, this.panelSecret)) {
      throw new ConnectError('unknown or expired session', Code.Unauthenticated)
    }
  }

  private authorizeAgent(context: HandlerContext): void {
    const token = bearer(context.requestHeader)
    if (!token || !this.linkSecret || !sameSecret(token.secret, this.linkSecret)) {
      throw new ConnectError('unknown or revoked link', Code.Unauthenticated)
    }
  }

  /** Marks the panel gone and schedules the session's end. */
  private detached(): void {
    this.panel = undefined
    for (const waiter of this.pending.values()) {
      waiter.reject(new ConnectError('the side panel closed before answering', Code.Unavailable))
    }
    this.pending.clear()
    void this.ctx.storage.setAlarm(Date.now() + DETACHED_GRACE_MS)
  }

  private async *subscribe(context: HandlerContext): AsyncGenerator<{ command: Command }> {
    this.authorizePanel(context)
    this.panel?.queue.close()
    const queue = new CommandQueue()
    const generation = ++this.generation
    this.panel = { queue, generation }
    await this.ctx.storage.deleteAlarm()
    try {
      for (;;) {
        const next = await queue.next(KEEPALIVE_MS, context.signal)
        if (next === 'closed') return
        yield {
          command: next === 'idle' ? create(CommandSchema, { action: { case: 'keepalive', value: {} } }) : next,
        }
      }
    } finally {
      if (this.panel?.generation === generation) this.detached()
    }
  }

  /** Sends one command to the panel and waits for its outcome. */
  private async dispatch(action: Action): Promise<Exclude<Outcome, { case: 'error' } | { case: undefined }>> {
    if (!this.panel) throw new ConnectError('the side panel is closed', Code.Unavailable)
    const id = `c${++this.nextId}`
    const outcome = new Promise<Outcome>((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.panel.queue.push(create(CommandSchema, { id, action }))

    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ConnectError('the side panel did not answer in time', Code.DeadlineExceeded))
      }, COMMAND_TIMEOUT_MS)
    })
    try {
      const result = await Promise.race([outcome, timeout])
      if (result.case === 'error') throw new ConnectError(result.value, Code.Unknown)
      if (result.case === undefined) throw wrongOutcome()
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  private storeShot(png: Uint8Array): string {
    const id = randomSecret().slice(0, 32)
    const created = Date.now()
    const sql = this.ctx.storage.sql
    for (let seq = 0, offset = 0; offset < png.byteLength || seq === 0; seq++, offset += CHUNK_BYTES) {
      sql.exec('INSERT INTO shot_chunks (shot, seq, data, created) VALUES (?, ?, ?, ?)', id, seq, png.slice(offset, offset + CHUNK_BYTES).buffer, created)
    }
    sql.exec(`DELETE FROM shot_chunks WHERE shot NOT IN (
      SELECT shot FROM shot_chunks GROUP BY shot ORDER BY MAX(created) DESC LIMIT ?)`, MAX_SHOTS)
    return id
  }

  private readShot(id: string): Uint8Array | undefined {
    const chunks = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer }>('SELECT data FROM shot_chunks WHERE shot = ? ORDER BY seq', id)
      .toArray()
      .map((row) => new Uint8Array(row.data))
    if (chunks.length === 0) return undefined
    const png = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
    let offset = 0
    for (const chunk of chunks) {
      png.set(chunk, offset)
      offset += chunk.byteLength
    }
    return png
  }
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  } catch {
    return false
  }
}
