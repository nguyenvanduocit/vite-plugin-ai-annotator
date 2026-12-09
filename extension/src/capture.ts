// Captures what the user sees of one element: the visible tab, cropped to the
// element's box. Uses chrome.tabs (no debugger attach, no Chrome warning bar).
import type { Rect } from './protocol'

/** Crop box in device pixels, clamped to the captured image. Undefined when nothing is visible. */
export function cropBox(
  viewport: Rect,
  scale: number,
  image: { width: number; height: number },
): { x: number; y: number; width: number; height: number } | undefined {
  const left = Math.max(0, Math.floor(viewport.x * scale))
  const top = Math.max(0, Math.floor(viewport.y * scale))
  const right = Math.min(image.width, Math.ceil((viewport.x + viewport.width) * scale))
  const bottom = Math.min(image.height, Math.ceil((viewport.y + viewport.height) * scale))
  if (right <= left || bottom <= top) return undefined
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export async function captureElement(windowId: number, viewport: Rect, devicePixelRatio: number): Promise<Blob | undefined> {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' })
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
  // The capture is in device pixels; the page's ratio converts its CSS pixels.
  const box = cropBox(viewport, devicePixelRatio, bitmap)
  if (!box) return undefined
  const canvas = new OffscreenCanvas(box.width, box.height)
  const context = canvas.getContext('2d')
  if (!context) return undefined
  context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height)
  bitmap.close()
  return canvas.convertToBlob({ type: 'image/png' })
}
