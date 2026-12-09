// One bridge session: owned by a side panel (its secret), reachable by agents
// through bucket links. Each bucket is a batch of picks the user sent to one
// agent, with its own link secret. An agent call becomes a Command on the
// panel's Subscribe stream; the panel's Complete resolves it. State lives in
// memory except images, which go to this object's SQLite storage.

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
  type SnipStyles,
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
/** SQLite rows hold at most 2 MB; images are split into chunks below that. */
const CHUNK_BYTES = 1_500_000
/** Agent screenshots, and the image of each snip captured when the user picked it. */
const BLOB_TABLES = ['shot_chunks', 'snip_chunks'] as const
type BlobTable = (typeof BLOB_TABLES)[number]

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

/** A batch of picks the user sent to one agent; its secret is that agent's link. */
interface Bucket {
  secret: string
  title: string
  snips: Snip[]
}

function wrongOutcome(): ConnectError {
  return new ConnectError('the side panel answered with a result for a different command', Code.Internal)
}

export class SessionObject extends DurableObject<Env> {
  private panelSecret: string | undefined
  /** The panel's picks not yet sent. */
  private drafts: Snip[] = []
  /** By bucket id. */
  private readonly buckets = new Map<string, Bucket>()
  /** Styles of each snip, by snip id; dropped once no draft or bucket holds the snip. */
  private styles = new Map<string, SnipStyles>()
  private panel: { queue: CommandQueue; generation: number } | undefined
  private generation = 0
  private readonly pending = new Map<string, Waiter>()
  private nextId = 0
  private origin = ''
  private readonly handlers: Map<string, (request: Request) => Promise<Response>>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    for (const table of BLOB_TABLES) {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY (id, seq))`)
    }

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
        this.drafts = request.snips
        this.collect()
        return {}
      },
      putSnipImage: (request, context) => {
        this.authorizePanel(context)
        if (!request.snipId) throw new ConnectError('snipId is required', Code.InvalidArgument)
        this.deleteBlob('snip_chunks', request.snipId)
        this.writeBlob('snip_chunks', request.snipId, request.png)
        return {}
      },
      putSnipStyles: (request, context) => {
        this.authorizePanel(context)
        if (!request.snipId) throw new ConnectError('snipId is required', Code.InvalidArgument)
        if (!request.styles) throw new ConnectError('styles is required', Code.InvalidArgument)
        this.styles.set(request.snipId, request.styles)
        return {}
      },
      createBucket: (request, context) => {
        this.authorizePanel(context)
        const bucketId = crypto.randomUUID()
        const bucket = { secret: randomSecret(), title: request.title, snips: request.snips }
        this.buckets.set(bucketId, bucket)
        return { bucketId, link: this.linkUrl(bucket) }
      },
      revokeBucket: (request, context) => {
        this.authorizePanel(context)
        if (!this.buckets.delete(request.bucketId)) throw new ConnectError('no bucket with that id', Code.NotFound)
        this.collect()
        return {}
      },
    })
    router.service(AgentService, {
      getSession: (_request, context) => {
        const bucket = this.authorizeAgent(context)
        const withImage = new Set(this.blobIds('snip_chunks'))
        const snips = bucket.snips.map((snip) => ({
          ...snip,
          imageUrl: withImage.has(snip.id) ? `${this.linkUrl(bucket)}/snips/${snip.id}.png` : '',
          hasStyles: this.styles.has(snip.id),
        }))
        return { panelConnected: this.panel !== undefined, title: bucket.title, snips }
      },
      getSnipStyles: (request, context) => {
        const bucket = this.authorizeAgent(context)
        const styles = bucket.snips.some((snip) => snip.id === request.snipId) ? this.styles.get(request.snipId) : undefined
        if (!styles) throw new ConnectError('no styles for that snipId; check hasStyles in GetSession', Code.NotFound)
        return { styles }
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
        const bucket = this.authorizeAgent(context)
        const outcome = await this.dispatch({ case: 'screenshot', value: request })
        if (outcome.case !== 'screenshot') throw wrongOutcome()
        const id = this.storeShot(outcome.value.png)
        return { url: `${this.linkUrl(bucket)}/shots/${id}.png`, width: outcome.value.width, height: outcome.value.height }
      },
    })
    this.handlers = new Map(router.handlers.map((handler) => [handler.requestPath, createFetchHandler(handler)]))
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    this.origin = url.origin

    const rpc = this.handlers.get(url.pathname)
    if (rpc) return rpc(request)

    const [, link, kind, id] = /^\/s\/([^/]+)(?:\/(shots|snips)\/([0-9a-f-]+)\.png)?$/.exec(url.pathname) ?? []
    const token = link ? parseToken(link) : undefined
    const bucket = token ? this.bucketFor(token.secret) : undefined
    if (!bucket) return new Response('unknown or revoked link', { status: 404 })
    if (!kind || !id) {
      return new Response(renderGuide(this.origin, link ?? ''), { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
    }
    const inBucket = kind === 'shots' || bucket.snips.some((snip) => snip.id === id)
    const png = inBucket ? this.readBlob(kind === 'shots' ? 'shot_chunks' : 'snip_chunks', id) : undefined
    return png ? new Response(png, { headers: { 'Content-Type': 'image/png' } }) : new Response('unknown image', { status: 404 })
  }

  override async alarm(): Promise<void> {
    if (this.panel) return
    // Gone past the grace, or this object restarted and lost the session.
    this.panelSecret = undefined
    this.drafts = []
    this.buckets.clear()
    this.styles.clear()
    await this.ctx.storage.deleteAll()
  }

  private open(): { panelSecret: string } {
    if (this.panelSecret) throw new ConnectError('session already open', Code.AlreadyExists)
    this.panelSecret = randomSecret()
    this.detached()
    return { panelSecret: `${this.ctx.id.toString()}.${this.panelSecret}` }
  }

  private linkUrl(bucket: Bucket): string {
    return `${this.origin}/s/${this.ctx.id.toString()}.${bucket.secret}`
  }

  private bucketFor(secret: string): Bucket | undefined {
    for (const bucket of this.buckets.values()) if (sameSecret(secret, bucket.secret)) return bucket
    return undefined
  }

  /** Drops the images and styles of snips that no draft or bucket holds. */
  private collect(): void {
    const kept = new Set([...this.drafts, ...Array.from(this.buckets.values(), (b) => b.snips).flat()].map((snip) => snip.id))
    for (const id of this.blobIds('snip_chunks')) if (!kept.has(id)) this.deleteBlob('snip_chunks', id)
    for (const id of this.styles.keys()) if (!kept.has(id)) this.styles.delete(id)
  }

  private authorizePanel(context: HandlerContext): void {
    const token = bearer(context.requestHeader)
    if (!token || !this.panelSecret || !sameSecret(token.secret, this.panelSecret)) {
      throw new ConnectError('unknown or expired session', Code.Unauthenticated)
    }
  }

  /** The caller's bucket. */
  private authorizeAgent(context: HandlerContext): Bucket {
    const token = bearer(context.requestHeader)
    const bucket = token ? this.bucketFor(token.secret) : undefined
    if (!bucket) throw new ConnectError('unknown or revoked link', Code.Unauthenticated)
    return bucket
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
    this.writeBlob('shot_chunks', id, png)
    this.ctx.storage.sql.exec(`DELETE FROM shot_chunks WHERE id NOT IN (
      SELECT id FROM shot_chunks GROUP BY id ORDER BY MAX(created) DESC LIMIT ?)`, MAX_SHOTS)
    return id
  }

  private writeBlob(table: BlobTable, id: string, bytes: Uint8Array): void {
    const created = Date.now()
    for (let seq = 0, offset = 0; offset < bytes.byteLength || seq === 0; seq++, offset += CHUNK_BYTES) {
      this.ctx.storage.sql.exec(
        `INSERT INTO ${table} (id, seq, data, created) VALUES (?, ?, ?, ?)`,
        id, seq, bytes.slice(offset, offset + CHUNK_BYTES).buffer, created,
      )
    }
  }

  private readBlob(table: BlobTable, id: string): Uint8Array | undefined {
    const chunks = this.ctx.storage.sql
      .exec<{ data: ArrayBuffer }>(`SELECT data FROM ${table} WHERE id = ? ORDER BY seq`, id)
      .toArray()
      .map((row) => new Uint8Array(row.data))
    if (chunks.length === 0) return undefined
    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  }

  private deleteBlob(table: BlobTable, id: string): void {
    this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE id = ?`, id)
  }

  private blobIds(table: BlobTable): string[] {
    return this.ctx.storage.sql.exec<{ id: string }>(`SELECT DISTINCT id FROM ${table}`).toArray().map((row) => row.id)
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
