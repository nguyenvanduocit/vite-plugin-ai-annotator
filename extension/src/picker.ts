// Injected into a page by the side panel. Each click snips one element and
// waits for the panel to capture it; Esc (or Stop in the panel) ends picking.
// Re-injecting into a page that is already picking does nothing.
import { INSPECTING_CLASS, createInspectionManager } from '../../src/annotator/inspection'
import { XPathUtils } from '../../src/utils/xpath'
import { PICK_ENDED, PICKED, STOP_PICK, isMessage, type Picked } from './protocol'
import { readStyles } from './styles'

const OUTER_HTML_LIMIT = 20_000
const LABEL_TEXT_LIMIT = 40
const ACTIVE_FLAG = '__aiAnnotatorPicking'
const OVERLAY_SELECTOR = '.annotator-hover-overlay'
/** Chrome drops :hover under the shield about 100 ms after it appears. */
const HOVER_WAIT_FRAMES = 30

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
    styles: readStyles(element),
  }
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()))

/**
 * Puts the page back the way it looks without the picker: no highlight, no
 * crosshair cursor, and no :hover (an invisible shield takes the pointer).
 * Returns the function that brings the picker back.
 */
function stepAside(): () => void {
  const overlays = Array.from(document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR))
  for (const overlay of overlays) overlay.style.visibility = 'hidden'
  document.body.classList.remove(INSPECTING_CLASS)
  const shield = document.createElement('div')
  shield.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:transparent;pointer-events:auto'
  document.documentElement.append(shield)
  return () => {
    shield.remove()
    document.body.classList.add(INSPECTING_CLASS)
    for (const overlay of overlays) overlay.style.visibility = ''
  }
}

/** Waits until the element is no longer hovered, then ends the transitions that started. */
async function settle(element: Element): Promise<void> {
  for (let frame = 0; frame < HOVER_WAIT_FRAMES && element.matches(':hover'); frame++) await nextFrame()
  for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish()
  await nextFrame()
  await nextFrame()
}

/** Steps aside, reads the element and lets the panel capture the screen, then comes back. */
async function capture(element: Element): Promise<void> {
  const comeBack = stepAside()
  try {
    await settle(element)
    await chrome.runtime.sendMessage(snip(element))
  } finally {
    comeBack()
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
