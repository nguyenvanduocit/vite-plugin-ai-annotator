// Message shapes between the picker (in a page) and the side panel.
// Dependency-free: the picker is injected into pages and must stay small.

export const PICKED = 'annotator:picked'
export const PICK_ENDED = 'annotator:pick-ended'
export const STOP_PICK = 'annotator:stop-pick'

export interface Picked {
  type: typeof PICKED
  url: string
  title: string
  selector: string
  xpath: string
  outerHtml: string
  rect: { x: number; y: number; width: number; height: number }
}

export function isMessage(message: unknown, type: string): boolean {
  return typeof message === 'object' && message !== null && Reflect.get(message, 'type') === type
}
