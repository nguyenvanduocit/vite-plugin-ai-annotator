// The side panel: owns the bridge session (open while the panel is open),
// the snip list, and picking on the current tab.
import { LitElement, css, html } from 'lit'
import { customElement, state } from 'lit/decorators.js'
import { create } from '@bufbuild/protobuf'
import { z } from 'zod'
import { SnipSchema, type Snip } from '../../gen/annotator/v1/bridge_pb'
import { openBridge, type Bridge, type BridgeStatus } from './bridge'
import { detachAll } from './commands'
import { PickedSchema } from './messages'
import { PICK_ENDED, STOP_PICK, isMessage } from './protocol'

const DEFAULT_SERVER = 'https://annotator-bridge.aiocean.io'
const StoredSchema = z.object({ serverUrl: z.string().optional() })
const SAVE_DELAY_MS = 400

@customElement('annotator-panel')
export class AnnotatorPanel extends LitElement {
  @state() private serverUrl = DEFAULT_SERVER
  @state() private status: BridgeStatus | 'error' = 'connecting'
  @state() private error = ''
  @state() private link = ''
  @state() private snips: Snip[] = []
  @state() private pickingTabId: number | undefined
  @state() private copied = false

  private bridge: Bridge | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  override async connectedCallback(): Promise<void> {
    super.connectedCallback()
    chrome.runtime.onMessage.addListener(this.onMessage)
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
    try {
      this.bridge = await openBridge(this.serverUrl, (status) => (this.status = status))
      this.link = this.bridge.link
      await this.bridge.putSnips(this.snips)
    } catch (error) {
      this.status = 'error'
      this.error = error instanceof Error ? error.message : String(error)
    }
  }

  private readonly onMessage = (message: unknown, sender: chrome.runtime.MessageSender): void => {
    const picked = PickedSchema.safeParse(message)
    if (picked.success) {
      const { type: _type, rect, ...fields } = picked.data
      this.setSnips([
        ...this.snips,
        create(SnipSchema, { ...fields, id: crypto.randomUUID(), tabId: sender.tab?.id ?? 0, rect }),
      ])
      return
    }
    if (isMessage(message, PICK_ENDED) && sender.tab?.id === this.pickingTabId) {
      this.pickingTabId = undefined
    }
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
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker.js'] })
      this.pickingTabId = tab.id
    } catch (error) {
      this.error = `Cannot pick on this page: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  private stopPick(): void {
    if (this.pickingTabId !== undefined) void chrome.tabs.sendMessage(this.pickingTabId, { type: STOP_PICK }).catch(() => undefined)
    this.pickingTabId = undefined
  }

  private async copyLink(): Promise<void> {
    await navigator.clipboard.writeText(this.link)
    this.copied = true
    setTimeout(() => (this.copied = false), 1500)
  }

  private async rotate(): Promise<void> {
    if (this.bridge) this.link = await this.bridge.rotateLink()
  }

  private async saveServer(event: Event): Promise<void> {
    if (!(event.target instanceof HTMLInputElement)) return
    this.serverUrl = event.target.value.trim().replace(/\/+$/, '')
    await chrome.storage.local.set({ serverUrl: this.serverUrl })
    await this.connect()
  }

  private editComment(id: string, comment: string): void {
    this.setSnips(this.snips.map((s) => (s.id === id ? { ...s, comment } : s)), SAVE_DELAY_MS)
  }

  private removeSnip(id: string): void {
    this.setSnips(this.snips.filter((s) => s.id !== id))
  }

  override render() {
    const live = this.status === 'live'
    return html`
      <header>
        <span class="dot ${this.status}"></span>
        <strong>AI Annotator</strong>
        <span class="status">${this.status}</span>
      </header>

      <section class="link">
        <code title=${this.link}>${this.link || '—'}</code>
        <div class="row">
          <button ?disabled=${!this.link} @click=${this.copyLink}>${this.copied ? 'Copied' : 'Copy link'}</button>
          <button ?disabled=${!live} @click=${this.rotate} title="Old link stops working">New link</button>
          ${this.status === 'expired' || this.status === 'error'
            ? html`<button @click=${this.connect}>Reconnect</button>`
            : ''}
        </div>
        <p class="hint">Give this link to an agent. It can read your snips and drive this browser while the panel is open.</p>
      </section>

      ${this.error ? html`<p class="error">${this.error}</p>` : ''}

      <section>
        ${this.pickingTabId === undefined
          ? html`<button class="primary" @click=${this.pick}>Pick elements on this tab</button>`
          : html`<button class="primary active" @click=${this.stopPick}>Stop picking (Esc)</button>`}
      </section>

      <ol class="snips">
        ${this.snips.map(
          (s) => html`
            <li>
              <div class="meta">
                <span class="host">${hostOf(s.url)}</span>
                <code>${s.selector}</code>
                <button class="x" title="Remove" @click=${() => this.removeSnip(s.id)}>×</button>
              </div>
              <textarea
                placeholder="What should the agent do with this?"
                .value=${s.comment}
                @input=${(e: Event) => e.target instanceof HTMLTextAreaElement && this.editComment(s.id, e.target.value)}
              ></textarea>
            </li>
          `,
        )}
      </ol>

      <details>
        <summary>Server</summary>
        <input .value=${this.serverUrl} @change=${this.saveServer} spellcheck="false" />
      </details>
    `
  }

  static override styles = css`
    :host { display: block; padding: 12px; color: #d7e2ee; font: 13px/1.4 system-ui, sans-serif; }
    header { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
    .status { margin-left: auto; color: #7d8b99; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #7d8b99; }
    .dot.live { background: #2ee6a6; }
    .dot.error, .dot.expired { background: #ff5c7a; }
    section { margin-bottom: 12px; }
    .link code { display: block; padding: 6px 8px; background: #121a23; border-radius: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row { display: flex; gap: 6px; margin-top: 6px; }
    .hint { color: #7d8b99; font-size: 12px; margin: 6px 0 0; }
    .error { color: #ff5c7a; }
    button { background: #1b2632; color: inherit; border: 1px solid #2a3846; border-radius: 6px; padding: 5px 10px; cursor: pointer; font: inherit; }
    button:disabled { opacity: 0.4; cursor: default; }
    button.primary { width: 100%; padding: 8px; background: #11324a; border-color: #1f5f8b; }
    button.primary.active { background: #4a1a26; border-color: #8b1f3b; }
    .snips { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
    .snips li { background: #121a23; border-radius: 8px; padding: 8px; }
    .meta { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; min-width: 0; }
    .meta code { color: #7d8b99; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
    .host { color: #2ee6a6; }
    .x { padding: 0 6px; }
    textarea, input { width: 100%; box-sizing: border-box; background: #0b0f14; color: inherit; border: 1px solid #2a3846; border-radius: 6px; padding: 6px; font: inherit; }
    textarea { resize: vertical; min-height: 48px; }
    details { margin-top: 16px; color: #7d8b99; }
  `
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
