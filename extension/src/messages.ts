// The side panel parses what pages send it.
import { z } from 'zod'
import { PICKED, type StyleNodeData } from './protocol'

const RectSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })

const StyleMapSchema = z.record(z.string(), z.string())

const StyleNodeSchema: z.ZodType<StyleNodeData> = z.lazy(() =>
  z.object({
    tag: z.string(),
    style: StyleMapSchema,
    before: StyleMapSchema.optional(),
    after: StyleMapSchema.optional(),
    children: z.array(StyleNodeSchema),
  }),
)

const PickedStylesSchema = z.object({
  root: StyleNodeSchema,
  variables: StyleMapSchema,
  fonts: z.array(z.object({ family: z.string(), weight: z.string(), style: z.string(), src: z.string() })),
  stylesheets: z.array(z.string()),
  omittedNodes: z.number().int().nonnegative(),
})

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
  styles: PickedStylesSchema,
})
