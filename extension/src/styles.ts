// Reads what an agent needs to rebuild a picked element: computed styles of
// the element and everything inside it, the CSS variables and the web fonts.
// Runs in the page inside the picker bundle, so it stays dependency-free.
import type { PickedFont, PickedStyles, StyleNodeData } from './protocol'

/** Elements read per pick; deeper or later ones are counted, not read. */
const MAX_NODES = 400
const MAX_VARIABLES = 500
const CLASSES_IN_TAG = 3
const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META'])
/** SVG internals are drawn from the attributes in outerHtml. */
const LEAF_TAGS = new Set(['svg'])

/** Inherited properties: a child keeps one only when it differs from its parent's. */
const INHERITED: readonly string[] = [
  'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-align', 'text-transform', 'white-space', 'text-shadow', 'cursor', 'visibility',
  '-webkit-text-fill-color',
]

/** Other properties, with the values that mean "not set" (left out). */
const OWN: ReadonlyArray<readonly [string, string | readonly string[]]> = [
  ['display', []], ['width', 'auto'], ['height', 'auto'],
  ['position', 'static'], ['top', 'auto'], ['right', 'auto'], ['bottom', 'auto'], ['left', 'auto'],
  ['z-index', 'auto'], ['box-sizing', 'content-box'], ['float', 'none'],
  ['min-width', ['auto', '0px']], ['min-height', ['auto', '0px']], ['max-width', 'none'], ['max-height', 'none'],
  ['margin-top', '0px'], ['margin-right', '0px'], ['margin-bottom', '0px'], ['margin-left', '0px'],
  ['padding-top', '0px'], ['padding-right', '0px'], ['padding-bottom', '0px'], ['padding-left', '0px'],
  ['overflow-x', 'visible'], ['overflow-y', 'visible'],
  ['flex-direction', 'row'], ['flex-wrap', 'nowrap'], ['justify-content', 'normal'], ['align-items', 'normal'],
  ['align-content', 'normal'], ['align-self', 'auto'], ['justify-self', 'auto'],
  ['flex-grow', '0'], ['flex-shrink', '1'], ['flex-basis', 'auto'], ['order', '0'],
  ['row-gap', 'normal'], ['column-gap', 'normal'],
  ['grid-template-columns', 'none'], ['grid-template-rows', 'none'], ['grid-auto-flow', 'row'],
  ['grid-column', ['auto', 'auto / auto']], ['grid-row', ['auto', 'auto / auto']],
  ['background-color', 'rgba(0, 0, 0, 0)'], ['background-image', 'none'], ['background-size', 'auto'],
  ['background-position', '0% 0%'], ['background-repeat', 'repeat'], ['background-clip', 'border-box'],
  ['border-top-left-radius', '0px'], ['border-top-right-radius', '0px'],
  ['border-bottom-right-radius', '0px'], ['border-bottom-left-radius', '0px'],
  ['box-shadow', 'none'], ['opacity', '1'], ['transform', 'none'], ['filter', 'none'],
  ['backdrop-filter', 'none'], ['mix-blend-mode', 'normal'], ['clip-path', 'none'],
  ['object-fit', 'fill'], ['object-position', '50% 50%'], ['aspect-ratio', 'auto'],
  ['vertical-align', 'baseline'], ['text-decoration-line', 'none'], ['text-overflow', 'clip'],
]
const SIDES = ['top', 'right', 'bottom', 'left'] as const

type Read = (property: string) => string

/**
 * The values worth sending: own properties that differ from "not set",
 * inherited ones that differ from the parent's (all of them at the root),
 * and borders only on sides that have one.
 */
export function keptStyle(read: Read, parent: Record<string, string> | undefined): Record<string, string> {
  const style: Record<string, string> = {}
  for (const property of INHERITED) {
    const value = read(property)
    if (value && value !== parent?.[property]) style[property] = value
  }
  for (const [property, unset] of OWN) {
    const value = read(property)
    if (value && !(typeof unset === 'string' ? value === unset : unset.includes(value))) style[property] = value
  }
  for (const side of SIDES) {
    const borderStyle = read(`border-${side}-style`)
    if (!borderStyle || borderStyle === 'none') continue
    style[`border-${side}`] = `${read(`border-${side}-width`)} ${borderStyle} ${read(`border-${side}-color`)}`
  }
  return style
}

/** The resolved style of one element; inherited properties carry on from `inherited`. */
function ownStyle(element: Element, inherited: Record<string, string> | undefined): Record<string, string> {
  const computed = getComputedStyle(element)
  return keptStyle((property) => computed.getPropertyValue(property), inherited)
}

function pseudoStyle(element: Element, pseudo: '::before' | '::after', host: Record<string, string>): Record<string, string> | undefined {
  const computed = getComputedStyle(element, pseudo)
  const content = computed.getPropertyValue('content')
  if (!content || content === 'none' || content === 'normal') return undefined
  return { content, ...keptStyle((property) => computed.getPropertyValue(property), host) }
}

function tagOf(element: Element): string {
  const classes = Array.from(element.classList).slice(0, CLASSES_IN_TAG)
  return [element.tagName.toLowerCase(), ...classes].join('.')
}

/** All inherited values in effect, so children compare against the real parent value. */
function effective(style: Record<string, string>, parent: Record<string, string> | undefined): Record<string, string> {
  return { ...parent, ...style }
}

function readTree(root: Element): { root: StyleNodeData; omittedNodes: number; families: Set<string> } {
  let read = 0
  let omittedNodes = 0
  const families = new Set<string>()

  const visit = (element: Element, parent: Record<string, string> | undefined): StyleNodeData => {
    read++
    const style = ownStyle(element, parent)
    const inherited = effective(style, parent)
    for (const family of (inherited['font-family'] ?? '').split(',')) families.add(normalizeFamily(family))
    const node: StyleNodeData = { tag: tagOf(element), style, children: [] }
    const before = pseudoStyle(element, '::before', inherited)
    const after = pseudoStyle(element, '::after', inherited)
    if (before) node.before = before
    if (after) node.after = after
    if (LEAF_TAGS.has(element.tagName.toLowerCase())) return node
    for (const child of Array.from(element.children)) {
      if (SKIPPED_TAGS.has(child.tagName)) continue
      if (read >= MAX_NODES) {
        omittedNodes += 1 + child.querySelectorAll('*').length
        continue
      }
      node.children.push(visit(child, inherited))
    }
    return node
  }

  return { root: visit(root, undefined), omittedNodes, families }
}

function normalizeFamily(family: string): string {
  return family.trim().replace(/^["']|["']$/g, '').toLowerCase()
}

/** Rules of every stylesheet the page lets us read; cross-origin ones throw and are skipped. */
function readableRules(): CSSRule[] {
  const rules: CSSRule[] = []
  const walk = (list: CSSRuleList): void => {
    for (const rule of Array.from(list)) {
      rules.push(rule)
      if (rule instanceof CSSImportRule && rule.styleSheet) walkSheet(rule.styleSheet)
      else if (rule instanceof CSSGroupingRule) walk(rule.cssRules)
    }
  }
  const walkSheet = (sheet: CSSStyleSheet): void => {
    try {
      walk(sheet.cssRules)
    } catch {
      // Cross-origin stylesheet: its URL is listed in `stylesheets` instead.
    }
  }
  for (const sheet of Array.from(document.styleSheets)) walkSheet(sheet)
  return rules
}

function variablesAt(element: Element, rules: CSSRule[]): Record<string, string> {
  const names = new Set<string>()
  for (const rule of rules) {
    if (!(rule instanceof CSSStyleRule)) continue
    for (const property of Array.from(rule.style)) if (property.startsWith('--')) names.add(property)
  }
  const computed = getComputedStyle(element)
  for (const property of Array.from(computed)) if (property.startsWith('--')) names.add(property)

  const variables: Record<string, string> = {}
  for (const name of Array.from(names).sort().slice(0, MAX_VARIABLES)) {
    const value = computed.getPropertyValue(name).trim()
    if (value) variables[name] = value
  }
  return variables
}

function absoluteUrls(src: string, base: string): string {
  return src.replace(/url\((["']?)([^"')]+)\1\)/g, (match, _quote: string, url: string) => {
    try {
      return `url("${new URL(url, base).href}")`
    } catch {
      return match
    }
  })
}

/** Loaded faces of the families in use, with their @font-face `src` when the stylesheet is readable. */
function fontsUsed(families: Set<string>, rules: CSSRule[]): PickedFont[] {
  const sources = new Map<string, string>()
  for (const rule of rules) {
    if (!(rule instanceof CSSFontFaceRule)) continue
    const family = normalizeFamily(rule.style.getPropertyValue('font-family'))
    const key = `${family}|${rule.style.getPropertyValue('font-weight') || '400'}|${rule.style.getPropertyValue('font-style') || 'normal'}`
    const base = rule.parentStyleSheet?.href ?? location.href
    sources.set(key, absoluteUrls(rule.style.getPropertyValue('src'), base))
  }

  const fonts: PickedFont[] = []
  const seen = new Set<string>()
  for (const face of Array.from(document.fonts)) {
    const family = normalizeFamily(face.family)
    const key = `${family}|${face.weight}|${face.style}`
    if (face.status !== 'loaded' || !families.has(family) || seen.has(key)) continue
    seen.add(key)
    fonts.push({ family: face.family.replace(/^["']|["']$/g, ''), weight: face.weight, style: face.style, src: sources.get(key) ?? '' })
  }
  return fonts
}

function stylesheetUrls(): string[] {
  return Array.from(document.styleSheets)
    .map((sheet) => sheet.href)
    .filter((href): href is string => typeof href === 'string')
}

export function readStyles(element: Element): PickedStyles {
  const { root, omittedNodes, families } = readTree(element)
  const rules = readableRules()
  return {
    root,
    variables: variablesAt(element, rules),
    fonts: fontsUsed(families, rules),
    stylesheets: stylesheetUrls(),
    omittedNodes,
  }
}
