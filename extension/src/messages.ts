// The side panel parses what pages send it.
import { z } from 'zod'
import { PICKED } from './protocol'

export const PickedSchema = z.object({
  type: z.literal(PICKED),
  url: z.string(),
  title: z.string(),
  selector: z.string(),
  xpath: z.string(),
  outerHtml: z.string(),
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
})
