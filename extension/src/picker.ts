// Injected into a page by the side panel. Each click snips one element and
// waits for the panel to capture it; Esc (or Stop in the panel) ends picking.
// Re-injecting into a page that is already picking does nothing.
import { createInspectionManager } from '../../src/annotator/inspection'
import { XPathUtils } from '../../src/utils/xpath'
import { PICK_ENDED, PICKED, STOP_PICK, isMessage, type Picked } from './protocol'

const OUTER_HTML_LIMIT = 20_000
const LABEL_TEXT_LIMIT = 40
const ACTIVE_FLAG = '__aiAnnotatorPicking'
const OVERLAY_SELECTOR = '.annotator-hover-overlay'

/** `<a> "Learn more"`: the tag plus the first words a person would recognize it by. */
function label(element: Element): string {
  const tag = `<${element.tagName.toLowerCase()}>`
  const text =
    element.getAttribute('aria-label') ??
    element.getAttribute('alt') ??
    (element instanceof HTMLElement ? element.innerText : element.textContent) ??
    ''
  const words = text.replace(/\s+/g, ' ').trim()
  if (!words) return tag
  return `${tag} "${words.length > LABEL_TEXT_LIMIT ? `${words.slice(0, LABEL_TEXT_LIMIT)}…` : words}"`
}

function snip(element: Element): Picked {
  const r = element.getBoundingClientRect()
  return {
    type: PICKED,
    url: location.href,
    title: document.title,
    label: label(element),
    selector: XPathUtils.generateEnhancedCSSSelector(element),
    xpath: XPathUtils.generateXPath(element),
    outerHtml: element.outerHTML.slice(0, OUTER_HTML_LIMIT),
    rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height },
    viewport: { x: r.x, y: r.y, width: r.width, height: r.height },
    devicePixelRatio,
  }
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

/** Hides the highlight, lets the panel capture the screen, then shows it again. */
async function capture(element: Element): Promise<void> {
  const overlays = Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR))
  for (const overlay of overlays) overlay.style.visibility = 'hidden'
  await nextFrame()
  await nextFrame()
  try {
    await chrome.runtime.sendMessage(snip(element))
  } finally {
    for (const overlay of overlays) overlay.style.visibility = ''
  }
}

function start(): void {
  // The extension's isolated world keeps its globals between injections.
  if (Reflect.get(globalThis, ACTIVE_FLAG) === true) return
  Reflect.set(globalThis, ACTIVE_FLAG, true)

  const stop = (): void => {
    inspection.destroy()
    chrome.runtime.onMessage.removeListener(onMessage)
    Reflect.set(globalThis, ACTIVE_FLAG, false)
    void chrome.runtime.sendMessage({ type: PICK_ENDED })
  }
  const onMessage = (message: unknown): void => {
    if (isMessage(message, STOP_PICK)) stop()
  }

  const inspection = createInspectionManager({
    onElementSelect: (element) => void capture(element).catch(() => undefined),
    onEscape: stop,
  })
  chrome.runtime.onMessage.addListener(onMessage)
  inspection.enterInspectionMode()
}

start()
