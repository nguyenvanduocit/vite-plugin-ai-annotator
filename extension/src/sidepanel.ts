// The side panel: owns the bridge session (open while the panel is open),
// the picks with the image of each, and picking on the current tab.
import { LitElement, css, html, nothing, type TemplateResult } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { z } from 'zod'
import { SnipSchema, SnipStylesSchema, type Snip } from '../../gen/annotator/v1/bridge_pb'
import { openBridge, type Bridge, type BridgeStatus } from './bridge'
import { captureElement } from './capture'
import { detachAll } from './commands'
import { PickedSchema } from './messages'
import { PICK_ENDED, STOP_PICK, isMessage } from './protocol'

const DEFAULT_SERVER = 'https://annotator-bridge.aiocean.io'
const StoredSchema = z.object({ serverUrl: z.string().optional() })
const SAVE_DELAY_MS = 400
const TITLE_LIMIT = 80
const COPIED_MS = 1600

type Status = BridgeStatus | 'error'

const STATUS_TEXT: Record<Status, string> = {
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  expired: 'Session ended',
  closed: 'Closed',
  error: 'Offline',
}

const icon = {
  close: html`<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>`,
  target: html`<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 1v3M8 12v3M1 8h3M12 8h3" /></svg>`,
}

function faviconUrl(pageUrl: string): string {
  return `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(pageUrl)}&size=32`
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** The first comment's first line, or the site: agents name the conversation after the first line. */
function titleFor(snips: readonly Snip[]): string {
  const comment = snips.map((s) => s.comment.trim()).find(Boolean)
  if (comment) {
    const [line = ''] = comment.split('\n')
    return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT)}…` : line
  }
  const [first] = snips
  return first ? `Look at what I picked on ${hostOf(first.url)}` : 'Work in my browser'
}

/** What a copy puts on the clipboard: the title line, then the link. */
function agentPrompt(title: string, link: string): string {
  return `${title}\n\nMy picks and live browser: ${link}`
}

/** A batch of picks sent to one agent: its link holds only these picks. */
interface SentBucket {
  id: string
  title: string
  link: string
  count: number
}

@customElement('annotator-panel')
export class AnnotatorPanel extends LitElement {
  @state() private serverUrl = DEFAULT_SERVER
  @state() private status: Status = 'connecting'
  @state() private error = ''
  @state() private snips: Snip[] = []
  /** Object URLs of each snip's captured image, by snip id. */
  @state() private images: ReadonlyMap<string, string> = new Map()
  @state() private pickingTabId: number | undefined
  /** Buckets sent this session, newest first. */
  @state() private sent: SentBucket[] = []
  @state() private sending = false
  /** Which copy button shows "Copied": `'send'` or a sent bucket's id. */
  @state() private copiedKey: string | undefined

  private bridge: Bridge | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  override async connectedCallback(): Promise<void> {
    super.connectedCallback()
    chrome.runtime.onMessage.addListener(this.onMessage)
    // Focus is often here (after "Pick element", while typing a comment), where the page's Esc listener never hears it.
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.pickingTabId !== undefined) this.stopPick()
    })
    window.addEventListener('pagehide', () => {
      this.bridge?.close()
      detachAll()
    })
    const stored = StoredSchema.parse(await chrome.storage.local.get('serverUrl'))
    this.serverUrl = stored.serverUrl ?? DEFAULT_SERVER
    await this.connect()
  }

  private async connect(): Promise<void> {
    this.bridge?.close()
    this.error = ''
    // The old session's links are dead.
    this.sent = []
    try {
      this.bridge = await openBridge(this.serverUrl, (status) => (this.status = status))
      await this.bridge.putSnips(this.snips)
    } catch (error) {
      this.status = 'error'
      this.error = `Can't reach ${hostOf(this.serverUrl)}. Check your connection or the server address below.`
      console.error('[annotator] connect failed', error)
    }
  }

  /** Answers the picker only after capturing, so its highlight stays hidden until then. */
  private readonly onMessage = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean => {
    const picked = PickedSchema.safeParse(message)
    if (picked.success && sender.tab?.id !== undefined) {
      void this.addPick(picked.data, sender.tab.id, sender.tab.windowId).finally(() => sendResponse())
      return true
    }
    if (isMessage(message, PICK_ENDED) && sender.tab?.id === this.pickingTabId) this.pickingTabId = undefined
    return false
  }

  private async addPick(picked: z.infer<typeof PickedSchema>, tabId: number, windowId: number): Promise<void> {
    const id = crypto.randomUUID()
    const image = await captureElement(windowId, picked.viewport, picked.devicePixelRatio).catch((error: unknown) => {
      console.error('[annotator] capture failed', error)
      return undefined
    })
    const { url, title, label, selector, xpath, outerHtml, rect } = picked
    this.setSnips([...this.snips, create(SnipSchema, { id, tabId, url, title, label, selector, xpath, outerHtml, rect })])
    await Promise.all([this.uploadStyles(id, picked.styles), image && this.uploadImage(id, image)])
  }

  private async uploadStyles(id: string, styles: z.infer<typeof PickedSchema>['styles']): Promise<void> {
    await this.bridge
      ?.putSnipStyles(id, create(SnipStylesSchema, styles))
      .catch((error: unknown) => console.error('[annotator] styles upload failed', error))
  }

  private async uploadImage(id: string, image: Blob): Promise<void> {
    this.images = new Map(this.images).set(id, URL.createObjectURL(image))
    const png = new Uint8Array(await image.arrayBuffer())
    await this.bridge?.putSnipImage(id, png).catch((error: unknown) => console.error('[annotator] image upload failed', error))
  }

  private setSnips(snips: Snip[], delay = 0): void {
    this.snips = snips
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.bridge?.putSnips(this.snips).catch((error: unknown) => console.error('[annotator] putSnips failed', error))
    }, delay)
  }

  private async pick(): Promise<void> {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tab?.id === undefined) return
    this.error = ''
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker.js'] })
      this.pickingTabId = tab.id
    } catch {
      this.error = "Chrome doesn't allow picking on this page (browser pages and the Web Store are off limits). Switch to a website tab."
    }
  }

  private stopPick(): void {
    if (this.pickingTabId !== undefined) void chrome.tabs.sendMessage(this.pickingTabId, { type: STOP_PICK }).catch(() => undefined)
    this.pickingTabId = undefined
  }

  /** Freezes the current picks into a bucket with its own link, copies it, and clears the picks. */
  private async send(): Promise<void> {
    if (!this.bridge || this.sending) return
    this.sending = true
    this.error = ''
    try {
      const title = titleFor(this.snips)
      const snips = this.snips
      let bucket: SentBucket
      try {
        const { bucketId, link } = await this.bridge.createBucket(title, snips)
        bucket = { id: bucketId, title, link, count: snips.length }
      } catch (error) {
        console.error('[annotator] send failed', error)
        this.error = "Couldn't make a link. Your picks are still here; try again."
        return
      }
      this.sent = [bucket, ...this.sent]
      // Picks added while the bucket was being made stay for the next one.
      const images = new Map(this.images)
      for (const snip of snips) {
        const url = images.get(snip.id)
        if (url) URL.revokeObjectURL(url)
        images.delete(snip.id)
      }
      this.images = images
      this.setSnips(this.snips.filter((s) => !snips.includes(s)))
      await this.copyBucket(bucket, 'send')
    } finally {
      this.sending = false
    }
  }

  /** Copies a bucket's prompt; `key` is the button that shows "Copied". */
  private async copyBucket(bucket: SentBucket, key: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(agentPrompt(bucket.title, bucket.link))
    } catch (error) {
      // Chrome refuses the clipboard once the panel loses focus.
      console.error('[annotator] copy failed', error)
      this.error = `Link made but not copied. Use Copy on "${bucket.title}" in the Sent list.`
      return
    }
    this.copiedKey = key
    setTimeout(() => {
      if (this.copiedKey === key) this.copiedKey = undefined
    }, COPIED_MS)
  }

  /** Drops the row only once the link is dead, so a failed revoke can be retried. */
  private async revokeSent(id: string): Promise<void> {
    this.error = ''
    try {
      await this.bridge?.revokeBucket(id)
    } catch (error) {
      if (ConnectError.from(error).code !== Code.NotFound) {
        console.error('[annotator] revoke failed', error)
        this.error = "Couldn't revoke the link. It still works; try again."
        return
      }
    }
    this.sent = this.sent.filter((bucket) => bucket.id !== id)
  }

  private async saveServer(event: Event): Promise<void> {
    if (!(event.target instanceof HTMLInputElement)) return
    this.serverUrl = event.target.value.trim().replace(/\/+$/, '') || DEFAULT_SERVER
    await chrome.storage.local.set({ serverUrl: this.serverUrl })
    await this.connect()
  }

  private editComment(id: string, comment: string): void {
    this.setSnips(this.snips.map((s) => (s.id === id ? { ...s, comment } : s)), SAVE_DELAY_MS)
  }

  private removeSnip(id: string): void {
    const url = this.images.get(id)
    if (url) URL.revokeObjectURL(url)
    const images = new Map(this.images)
    images.delete(id)
    this.images = images
    this.setSnips(this.snips.filter((s) => s.id !== id))
  }

  private renderShare(): TemplateResult {
    if (this.status === 'expired' || this.status === 'error') {
      return html`
        <section class="share">
          <button class="primary" @click=${this.connect}>Start a new session</button>
          <p class="note">${this.status === 'expired' ? 'This session ended. A new one gets a new link; your picks carry over.' : this.error}</p>
        </section>
      `
    }
    return html`
      <section class="share">
        <button class="primary" ?disabled=${this.status !== 'live' || this.sending || this.copiedKey === 'send'} @click=${this.send}>
          ${this.copiedKey === 'send' ? 'Copied' : 'Copy for agent'}
        </button>
        <p class="note">Each copy is a new link holding the picks below. It can read them and control this browser until you revoke it or close this panel.</p>
      </section>
      ${this.renderSent()}
    `
  }

  private renderSent(): TemplateResult | typeof nothing {
    if (this.sent.length === 0) return nothing
    return html`
      <details class="sent">
        <summary>Sent (${this.sent.length})</summary>
        <ul>
          ${this.sent.map(
            (bucket) => html`
              <li>
                <span class="sent-title" title=${bucket.title}>${bucket.title}</span>
                <span class="sent-count">${bucket.count === 1 ? '1 pick' : `${bucket.count} picks`}</span>
                <button class="text" @click=${() => this.copyBucket(bucket, bucket.id)}>
                  ${this.copiedKey === bucket.id ? 'Copied' : 'Copy'}
                </button>
                <button class="revoke" @click=${() => this.revokeSent(bucket.id)} title="Revoke link" aria-label="Revoke link">${icon.close}</button>
              </li>
            `,
          )}
        </ul>
      </details>
    `
  }

  private renderCard(snip: Snip): TemplateResult {
    const image = this.images.get(snip.id)
    return html`
      <li class="card">
        <figure class="shot">
          ${image ? html`<img src=${image} alt=${snip.label} />` : html`<span class="shot-missing">No preview</span>`}
          <button class="remove" @click=${() => this.removeSnip(snip.id)} title="Remove pick" aria-label="Remove pick">${icon.close}</button>
        </figure>
        <div class="site"><img src=${faviconUrl(snip.url)} alt="" /><span>${hostOf(snip.url)}</span></div>
        <textarea
          rows="2"
          placeholder="What should the agent do with this?"
          .value=${snip.comment}
          @input=${(e: Event) => e.target instanceof HTMLTextAreaElement && this.editComment(snip.id, e.target.value)}
        ></textarea>
      </li>
    `
  }

  override render(): TemplateResult {
    const picking = this.pickingTabId !== undefined
    return html`
      <header>
        <h1>AI Annotator</h1>
        <span class="status ${this.status}">${STATUS_TEXT[this.status]}</span>
      </header>

      ${this.renderShare()}

      <button class="pick ${picking ? 'picking' : ''}" @click=${picking ? this.stopPick : this.pick}>
        ${picking ? html`<span class="pulse"></span>Click elements on the page. Esc stops.` : html`${icon.target}Pick element`}
      </button>
      ${this.error && this.status !== 'error' ? html`<p class="error">${this.error}</p>` : nothing}

      ${this.snips.length === 0
        ? html`
            <div class="empty">
              <p><strong>Nothing picked yet.</strong></p>
              <p>Click <em>Pick element</em>, then click anything on the page. Picks from other tabs and sites collect here.</p>
            </div>
          `
        : html`
            <h2>${this.snips.length === 1 ? '1 pick' : `${this.snips.length} picks`}</h2>
            <ul class="cards">${this.snips.map((snip) => this.renderCard(snip))}</ul>
          `}

      <details class="server">
        <summary>Server</summary>
        <input .value=${this.serverUrl} @change=${this.saveServer} spellcheck="false" aria-label="Server address" />
      </details>
    `
  }

  static override styles = css`
    :host {
      --table: #eceef1;
      --card: #ffffff;
      --ink: #1c2330;
      --muted: #5b6573;
      --line: #d5d9df;
      --cobalt: #2f5bea;
      --cobalt-deep: #2147c4;
      --live: #1e9e63;
      --danger: #c2413a;
      display: block;
      min-height: 100vh;
      box-sizing: border-box;
      padding: 16px 14px 24px;
      background: var(--table);
      color: var(--ink);
      font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif;
    }
    * { box-sizing: border-box; }
    svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: none; }
    button { font: inherit; color: inherit; cursor: pointer; border: none; background: none; }
    button:disabled { opacity: 0.45; cursor: default; }
    :focus-visible { outline: 2px solid var(--cobalt); outline-offset: 2px; }

    header { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 14px; }
    h1 { font-size: 15px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
    .status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
    .status::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--line); }
    .status.live { color: var(--live); }
    .status.live::before { background: var(--live); }
    .status.error, .status.expired { color: var(--danger); }
    .status.error::before, .status.expired::before { background: var(--danger); }

    .share { margin-bottom: 12px; }
    .primary { width: 100%; padding: 9px 12px; border-radius: 8px; background: var(--cobalt); color: #fff; font-weight: 600; }
    .primary:hover:not(:disabled) { background: var(--cobalt-deep); }
    .note { margin: 8px 2px 0; font-size: 12px; color: var(--muted); }

    .sent { margin-bottom: 12px; color: var(--muted); font-size: 12px; }
    .sent summary { cursor: pointer; }
    .sent ul { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 4px; }
    .sent li { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 10px; border-radius: 8px; background: var(--card); border: 1px solid var(--line); }
    .sent-title { flex: 1; min-width: 0; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sent-count { flex: none; }
    .text { flex: none; padding: 2px 6px; border-radius: 6px; color: var(--cobalt); font-weight: 600; }
    .text:hover { background: #e6ecfd; }
    .revoke { flex: none; display: grid; place-items: center; width: 24px; height: 24px; border-radius: 6px; color: var(--muted); }
    .revoke:hover { color: var(--danger); background: #fbeceb; }

    .pick { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 9px 12px; border-radius: 8px; background: var(--card); border: 1px solid var(--line); font-weight: 600; }
    .pick:hover { border-color: var(--cobalt); color: var(--cobalt); }
    .pick.picking { background: #e6ecfd; border: 1px solid var(--cobalt); color: var(--cobalt-deep); }
    .pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--cobalt); animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: 0.25; } }
    @media (prefers-reduced-motion: reduce) { .pulse { animation: none; } }
    .error { margin: 8px 2px 0; color: var(--danger); font-size: 12px; }

    h2 { margin: 18px 2px 8px; font-size: 12px; font-weight: 600; color: var(--muted); }
    .cards { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
    .card { background: var(--card); border-radius: 10px; padding: 8px; box-shadow: 0 1px 2px rgb(28 35 48 / 0.08), 0 0 0 1px rgb(28 35 48 / 0.05); }
    .shot {
      position: relative; margin: 0; border-radius: 6px; overflow: hidden; display: grid; place-items: center; min-height: 72px;
      background: repeating-conic-gradient(#f1f3f5 0 25%, #fafbfc 0 50%) 0 0 / 14px 14px;
    }
    .shot img { display: block; max-width: 100%; max-height: 260px; object-fit: contain; }
    .shot-missing { color: var(--muted); font-size: 12px; }
    .remove { position: absolute; top: 6px; right: 6px; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: rgb(28 35 48 / 0.72); color: #fff; opacity: 0; }
    .card:hover .remove, .remove:focus-visible { opacity: 1; }
    .remove:hover { background: var(--danger); }
    .site { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 8px 2px 6px; color: var(--muted); font-size: 12px; }
    .site img { width: 14px; height: 14px; }
    textarea { display: block; width: 100%; resize: vertical; min-height: 40px; padding: 7px 8px; border-radius: 6px; border: 1px solid var(--line); background: #fbfbfc; color: var(--ink); font: inherit; }
    textarea:focus { outline: none; border-color: var(--cobalt); background: #fff; }

    .empty { margin-top: 14px; padding: 18px 16px; border: 1px dashed #b8bfc9; border-radius: 10px; color: var(--muted); text-align: center; }
    .empty p { margin: 0 0 4px; }
    .empty strong { color: var(--ink); }

    .server { margin-top: 22px; color: var(--muted); font-size: 12px; }
    .server summary { cursor: pointer; }
    .server input { width: 100%; margin-top: 6px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--ink); font: 12px ui-monospace, Menlo, monospace; }
  `
}
