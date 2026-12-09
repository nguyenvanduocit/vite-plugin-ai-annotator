// Runs the agent's commands in the browser: chrome.tabs for tabs, the
// Chrome DevTools Protocol (chrome.debugger) for everything inside a tab.
import { z } from 'zod'
import { create } from '@bufbuild/protobuf'
import {
  CdpResponseSchema,
  ListTabsResponseSchema,
  OpenTabResponseSchema,
  ScreenshotCaptureSchema,
  TabSchema,
  type Command,
  type CompleteRequest,
  type Tab,
} from '../../gen/annotator/v1/bridge_pb'

type Outcome = CompleteRequest['result']

const attached = new Set<number>()
chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) attached.delete(source.tabId)
})

async function cdp(tabId: number, method: string, params?: object): Promise<unknown> {
  if (!attached.has(tabId)) {
    await chrome.debugger.attach({ tabId }, '1.3')
    attached.add(tabId)
  }
  return chrome.debugger.sendCommand({ tabId }, method, params)
}

const ParamsSchema = z.record(z.string(), z.unknown())
const CaptureSchema = z.object({ data: z.string() })
const RectSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
const EvaluateSchema = z.object({
  result: z.object({ value: z.unknown().optional() }),
  exceptionDetails: z.object({ text: z.string() }).optional(),
})
const LayoutSchema = z.object({ cssContentSize: z.object({ width: z.number(), height: z.number() }) })

function decodeBase64(data: string): Uint8Array {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
}

/** PNG width/height from the IHDR chunk. */
function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return png.byteLength >= 24 ? { width: view.getUint32(16), height: view.getUint32(20) } : { width: 0, height: 0 }
}

async function elementRect(tabId: number, selector: string): Promise<z.infer<typeof RectSchema>> {
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
  })()`
  const evaluated = EvaluateSchema.parse(await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true }))
  if (evaluated.exceptionDetails) throw new Error(evaluated.exceptionDetails.text)
  const rect = RectSchema.nullable().parse(evaluated.result.value ?? null)
  if (!rect) throw new Error(`no element matches ${selector}`)
  return rect
}

async function screenshot(tabId: number, selector: string, fullPage: boolean): Promise<Outcome> {
  let params: object = { format: 'png' }
  if (selector) {
    params = { format: 'png', captureBeyondViewport: true, clip: { ...(await elementRect(tabId, selector)), scale: 1 } }
  } else if (fullPage) {
    const { cssContentSize } = LayoutSchema.parse(await cdp(tabId, 'Page.getLayoutMetrics'))
    params = { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, ...cssContentSize, scale: 1 } }
  }
  const png = decodeBase64(CaptureSchema.parse(await cdp(tabId, 'Page.captureScreenshot', params)).data)
  return { case: 'screenshot', value: create(ScreenshotCaptureSchema, { png, ...pngSize(png) }) }
}

function toTab(tab: chrome.tabs.Tab): Tab {
  return create(TabSchema, { id: tab.id ?? 0, url: tab.url || tab.pendingUrl || '', title: tab.title ?? '', active: tab.active })
}

async function run(action: Command['action']): Promise<Outcome> {
  switch (action.case) {
    case 'listTabs': {
      const tabs = await chrome.tabs.query({})
      return { case: 'listTabs', value: create(ListTabsResponseSchema, { tabs: tabs.filter((t) => t.id !== undefined).map(toTab) }) }
    }
    case 'openTab': {
      const tab = await chrome.tabs.create({ url: action.value.url })
      return { case: 'openTab', value: create(OpenTabResponseSchema, { tab: toTab(tab) }) }
    }
    case 'cdp': {
      const { tabId, method, paramsJson } = action.value
      const params = paramsJson ? ParamsSchema.parse(JSON.parse(paramsJson)) : undefined
      const result = await cdp(tabId, method, params)
      return { case: 'cdp', value: create(CdpResponseSchema, { resultJson: JSON.stringify(result ?? {}) }) }
    }
    case 'screenshot':
      return screenshot(action.value.tabId, action.value.selector, action.value.fullPage)
    case 'keepalive':
    case undefined:
      return { case: undefined }
  }
}

/** Runs one command; failures become the `error` outcome the agent sees. */
export async function execute(action: Command['action']): Promise<Outcome> {
  try {
    return await run(action)
  } catch (error) {
    return { case: 'error', value: error instanceof Error ? error.message : String(error) }
  }
}

export function detachAll(): void {
  for (const tabId of attached) void chrome.debugger.detach({ tabId }).catch(() => undefined)
  attached.clear()
}
