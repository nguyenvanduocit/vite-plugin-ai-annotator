// Injected into a page by the side panel. Each click snips one element; Esc
// (or Stop in the panel) ends picking. Re-injecting into a page that is
// already picking does nothing.
import { createInspectionManager } from '../../src/annotator/inspection'
import { XPathUtils } from '../../src/utils/xpath'
import { PICK_ENDED, PICKED, STOP_PICK, isMessage, type Picked } from './protocol'

const OUTER_HTML_LIMIT = 20_000
const ACTIVE_FLAG = '__aiAnnotatorPicking'

function snip(element: Element): Picked {
  const r = element.getBoundingClientRect()
  return {
    type: PICKED,
    url: location.href,
    title: document.title,
    selector: XPathUtils.generateEnhancedCSSSelector(element),
    xpath: XPathUtils.generateXPath(element),
    outerHtml: element.outerHTML.slice(0, OUTER_HTML_LIMIT),
    rect: { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height },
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
    onElementSelect: (element) => void chrome.runtime.sendMessage(snip(element)),
    onEscape: stop,
  })
  chrome.runtime.onMessage.addListener(onMessage)
  inspection.enterInspectionMode()
}

start()
