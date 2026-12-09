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

Every call is a ConnectRPC unary call: \`POST\` JSON, \`Authorization: Bearer ${linkToken}\`.
Field names are camelCase. Errors come back as \`{"code": "...", "message": "..."}\`.

## 1. Read the snips

\`\`\`sh
${call('GetSession', '{}')}
\`\`\`

Each snip has \`tabId\`, \`url\`, \`title\`, \`label\`, \`selector\`, \`xpath\`, \`comment\` (what
the user wants), \`outerHtml\` (capped), \`rect\` and \`imageUrl\`: a PNG of the element exactly as
the user saw it when picking. Look at it first.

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

- \`Runtime.evaluate\` with \`returnByValue: true\`: read computed styles, DOM, fonts, CSS variables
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
