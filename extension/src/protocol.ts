// Message shapes between the picker (in a page) and the side panel.
// Dependency-free: the picker is injected into pages and must stay small.

export const PICKED = 'annotator:picked'
export const PICK_ENDED = 'annotator:pick-ended'
export const STOP_PICK = 'annotator:stop-pick'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Sent when the user clicks an element. The panel answers once it has
 * captured the visible tab, so the picker can hide its overlay meanwhile.
 */
export interface Picked {
  type: typeof PICKED
  url: string
  title: string
  label: string
  selector: string
  xpath: string
  outerHtml: string
  /** Position in the page (scroll included). */
  rect: Rect
  /** Position in the viewport, in CSS pixels: what the capture is cropped to. */
  viewport: Rect
  devicePixelRatio: number
}

export function isMessage(message: unknown, type: string): boolean {
  return typeof message === 'object' && message !== null && Reflect.get(message, 'type') === type
}
