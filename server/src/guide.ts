// The page an agent gets when it opens a session link: how to drive the user's
// browser through AgentService with plain HTTP.

export function renderGuide(baseUrl: string, linkToken: string): string {
  const api = `${baseUrl}/annotator.v1.AgentService`
  const call = (method: string, body: string): string =>
    `curl -s ${api}/${method} -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer ${linkToken}' \\\n  -d '${body}'`

  return `# AI Annotator browser session

This link controls a live Chrome window through the AI Annotator side panel.
The user picked elements ("snips") on one or more sites; you can read them and
drive any tab with the Chrome DevTools Protocol (CDP). Calls fail with
\`unavailable\` while the side panel is closed.

These are the snips the user gave you; other agents get their own links with
their own snips.

Every call is a ConnectRPC unary call: \`POST\` JSON, \`Authorization: Bearer ${linkToken}\`.
Field names are camelCase. Errors come back as \`{"code": "...", "message": "..."}\`.

## 1. Read the snips

\`\`\`sh
${call('GetSession', '{}')}
\`\`\`

Each snip has \`tabId\`, \`url\`, \`title\`, \`label\`, \`selector\`, \`xpath\`, \`comment\` (what
the user wants), \`outerHtml\` (capped), \`rect\` and \`imageUrl\`: a PNG of the element exactly as
the user saw it when picking. Look at it first.

### Styles of a snip

When a snip has \`hasStyles: true\`, its styles were read the moment the user picked it, so
they hold even after the page changes:

\`\`\`sh
${call('GetSnipStyles', '{"snipId": "..."}')}
\`\`\`

\`styles.root\` is a tree of the element and everything inside it, in the same order as the
elements of \`outerHtml\`. Each node has \`tag\` (\`div.card\`), \`style\` (computed values; values
equal to the default, and inherited ones equal to the parent's, are left out), and \`before\` /
\`after\` for pseudo-elements with content. \`variables\` holds the CSS custom properties resolved
at the element, \`fonts\` the web fonts in use with their \`@font-face\` \`src\` (empty when the
stylesheet is cross-origin), \`stylesheets\` the page's stylesheet URLs. \`omittedNodes\` > 0
means the tree was cut; read the rest live with CDP.

## 2. See it

\`\`\`sh
${call('Screenshot', '{"tabId": 123, "selector": ".hero"}')}
\`\`\`

Returns \`{"url": "...png", "width": ..., "height": ...}\`; fetch the PNG from \`url\`.
Omit \`selector\` for the viewport; add \`"fullPage": true\` for the whole page.

## 3. Inspect and act with CDP

\`Cdp\` runs any CDP method on a tab (https://chromedevtools.github.io/devtools-protocol/).
\`paramsJson\` is the params object as a JSON string; \`resultJson\` is Chrome's result.

\`\`\`sh
${call('Cdp', '{"tabId": 123, "method": "Runtime.evaluate", "paramsJson": "{\\"expression\\": \\"document.title\\", \\"returnByValue\\": true}"}')}
\`\`\`

Useful methods for cloning a UI:

- \`Runtime.evaluate\` with \`returnByValue: true\`: read the live DOM, styles after an interaction
- \`CSS.getComputedStyleForNode\`, \`DOM.getOuterHTML\` (call \`DOM.enable\` / \`CSS.enable\` first)
- \`Emulation.setDeviceMetricsOverride\`: responsive widths
- \`CSS.forcePseudoState\`: \`:hover\` / \`:focus\` states
- \`Input.dispatchMouseEvent\`, \`Input.insertText\`: click and type
- \`Page.navigate\`: go to another page

## 4. Tabs

\`\`\`sh
${call('ListTabs', '{}')}
${call('OpenTab', '{"url": "https://example.com"}')}
\`\`\`
`
}
