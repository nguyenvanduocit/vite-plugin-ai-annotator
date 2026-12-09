//! The page an agent gets when it opens a session link: how to drive the
//! user's browser through AgentService with plain HTTP.

pub fn render(base_url: &str, link_token: &str) -> String {
    let api = format!("{base_url}/annotator.v1.AgentService");
    let call = |method: &str, body: &str| {
        format!(
            "curl -s {api}/{method} -H 'Content-Type: application/json' \\\n  -H 'Authorization: Bearer {link_token}' \\\n  -d '{body}'"
        )
    };
    format!(
        r#"# AI Annotator browser session

This link controls a live Chrome window through the AI Annotator side panel.
The user picked elements ("snips") on one or more sites; you can read them and
drive any tab with the Chrome DevTools Protocol (CDP). Calls fail with
`unavailable` while the side panel is closed.

Every call is a ConnectRPC unary call: `POST` JSON, `Authorization: Bearer {link_token}`.
Field names are camelCase. Errors come back as `{{"code": "...", "message": "..."}}`.

## 1. Read the snips

```sh
{get_session}
```

Each snip has `tabId`, `url`, `title`, `selector`, `xpath`, `comment` (what the
user wants), `outerHtml` (capped) and `rect`.

## 2. See it

```sh
{screenshot}
```

Returns `{{"url": "...png", "width": ..., "height": ...}}`; fetch the PNG from `url`.
Omit `selector` for the viewport; add `"fullPage": true` for the whole page.

## 3. Inspect and act with CDP

`Cdp` runs any CDP method on a tab (https://chromedevtools.github.io/devtools-protocol/).
`paramsJson` is the params object as a JSON string; `resultJson` is Chrome's result.

```sh
{cdp}
```

Useful methods for cloning a UI:

- `Runtime.evaluate` with `returnByValue: true`: read computed styles, DOM, fonts, CSS variables
- `CSS.getComputedStyleForNode`, `DOM.getOuterHTML` (call `DOM.enable` / `CSS.enable` first)
- `Emulation.setDeviceMetricsOverride`: responsive widths
- `CSS.forcePseudoState`: `:hover` / `:focus` states
- `Input.dispatchMouseEvent`, `Input.insertText`: click and type
- `Page.navigate`: go to another page

## 4. Tabs

```sh
{list_tabs}
{open_tab}
```
"#,
        get_session = call("GetSession", "{}"),
        screenshot = call("Screenshot", r#"{"tabId": 123, "selector": ".hero"}"#),
        cdp = call(
            "Cdp",
            r#"{"tabId": 123, "method": "Runtime.evaluate", "paramsJson": "{\"expression\": \"document.title\", \"returnByValue\": true}"}"#
        ),
        list_tabs = call("ListTabs", "{}"),
        open_tab = call("OpenTab", r#"{"url": "https://example.com"}"#),
    )
}

