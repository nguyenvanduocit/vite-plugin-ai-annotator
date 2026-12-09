// The side panel parses what pages send it.
import { z } from 'zod'
import { PICKED } from './protocol'

const RectSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })

export const PickedSchema = z.object({
  type: z.literal(PICKED),
  url: z.string(),
  title: z.string(),
  label: z.string(),
  selector: z.string(),
  xpath: z.string(),
  outerHtml: z.string(),
  rect: RectSchema,
  viewport: RectSchema,
  devicePixelRatio: z.number().positive(),
})
