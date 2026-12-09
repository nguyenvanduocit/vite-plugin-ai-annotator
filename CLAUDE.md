# vite-plugin-ai-annotator

AI-powered browser element annotator for Vite. Users select UI elements in the browser, add feedback comments, and AI tools (Claude Code, Cursor, VS Code) receive structured element data via REST API and auto-setup skills.

## Commands

```bash
bun run build                 # All bundles: server + annotator + vite-plugin + types
bun run build:server          # CJS bundle -> dist/index.cjs (Node 18+)
bun run build:annotator       # IIFE bundle -> dist/annotator-toolbar.js (browser ES2020)
bun run build:vite-plugin     # ESM bundle -> dist/vite-plugin.js (Node, externals: vite)
bun run build:types           # Declarations via two tsconfigs (main + vite-plugin)
bun run typecheck             # tsc --noEmit (uses tsconfig.json, excludes vite-plugin.ts and rpc/define.ts)
bun src/index.ts              # Run server directly from source
bun link && bun link vite-plugin-ai-annotator  # Local dev linking (run build first)
```

## Publish

CI publishes to npm via OIDC Trusted Publishers — no `NPM_TOKEN` secret.

**Auto-release on push to master (default):**

The `Release` workflow runs on every push to `master`. `semantic-release` analyzes conventional-commit messages since the last tag, picks the bump (`feat:` → minor, `BREAKING CHANGE` → major, anything else conventional → patch), commits + tags + pushes, generates the GitHub Release, then a follow-up workflow step runs `npm publish --provenance --access public` in the workflow shell. The publish runs in the workflow shell deliberately — running it via `@semantic-release/exec` subprocess 404'd against the OIDC trusted-publisher endpoint, identical setup in a direct shell step works.

**Manual override:**

```bash
gh workflow run release.yml             # re-trigger semantic-release on current master
```

Use this when the auto-release run fails midway (e.g., commit + tag pushed but npm publish blew up). semantic-release sees the existing tag as baseline and resumes.

**Manual local publish (last-resort fallback):**

```bash
npm version patch -m "chore(release): %s"
git push --follow-tags
```

`NPM Publish` workflow triggers on the `v*` tag and publishes with provenance. Requires 2FA OTP if you publish from a workstation directly.

### ⚠ Commit-message gotcha: literal "BREAKING CHANGE"

The `conventional-commits` parser detects `BREAKING CHANGE` in a commit body even without the strict `BREAKING CHANGE: <description>` footer format — `BREAKING CHANGE -> major` (with a dash) is enough to trigger a major bump. Never write the literal phrase "BREAKING CHANGE" in a commit message body unless you actually intend to declare a breaking change. To talk about it, paraphrase ("breaking-change marker", "the BC keyword", etc.).

This bit us once already: the body of a `ci:` commit explaining release rules contained the literal text and shipped a `3.0.0` major bump.

**One-time npm trusted-publisher setup (already configured):**

1. https://www.npmjs.com/package/vite-plugin-ai-annotator/access → Trusted Publisher → Add
2. Publisher: GitHub Actions · Org: `nguyenvanduocit` · Repo: `vite-plugin-ai-annotator`
3. Workflow filename: `release.yml` (and a second entry for `npm-publish.yml`)
4. Environment: leave blank

Each CI publish exchanges GitHub's OIDC token for an npm publish token and emits a SLSA provenance attestation visible on the package page.

## Architecture

```
src/
  index.ts               CLI entry. Starts the server
  ws-server.ts           Express + Socket.IO server. Two access layers:
                           - REST API at /api/* for any HTTP client
                           - Socket.IO for browser toolbar communication
  vite-plugin.ts         Vite plugin. Spawns server as child process, injects toolbar script
                           into HTML (SPA via transformIndexHtml, SSR via middleware interception)
  paseo.ts               Send to Paseo: prompt builder, project matching, origin check, and the
                           `paseo` CLI calls (execFile) that start an agent in a new workspace
  auto-setup-skills.ts   Writes AI tool skill/instruction files with server address:
                           - .claude/skills/ai-annotator/SKILL.md (Claude Code)
                           - .cursor/rules/ai-annotator.mdc (Cursor, alwaysApply)
                           - .windsurf/rules/ai-annotator.md (Windsurf, always_on)
                           - AGENTS.md (Codex, marker-delimited)
                           - .github/instructions/ai-annotator.instructions.md (Copilot)
                           - .clinerules/ai-annotator.md (Cline)
  annotator-toolbar.ts   Lit web component (<annotator-toolbar>). Shadow DOM, cyberpunk UI
  annotator/
    selection.ts         Element selection manager (badges, overlays, text wrapping)
    inspection.ts        Hover inspection mode (mouse tracking, highlight overlays)
    detectors.ts         Framework detection (Vue, React, Angular, Svelte)
    toolbar-layout.ts    Pure toolbar placement: side/inset/top/collapsed, snap, viewport fit,
                           localStorage parsing (the toolbar can be dragged and tucked into an edge)
    constants.ts         Z-index hierarchy, color palette, console limits
  rpc/
    define.ts            RPC interface definitions (ServerFunctions, ClientFunctions)
    *.generated.ts       Auto-generated by socketrpc-gen from define.ts
  utils/
    logger.ts            Verbose-gated logger factory
    screenshot.ts        Saves base64 webp to $TMPDIR/ai-annotator-screenshots/
    feedback-fields.ts   Field selection for feedback payloads. Pure (no node/DOM),
                           shared by the REST API, the channel event, and the
                           browser's clipboard prompt — keep it import-free so the
                           browser bundle never pulls node:fs in through it
    xpath.ts             XPath utilities
```

## Build System

Three esbuild bundles via `scripts/build-*.js` (CJS scripts, not ESM):

| Bundle | Entry | Format | Platform | Minified | External |
|--------|-------|--------|----------|----------|----------|
| Server | src/index.ts | CJS | node18 | yes | cors |
| Annotator | src/annotator-toolbar.ts | IIFE | browser es2020 | no | none |
| Vite Plugin | src/vite-plugin.ts | ESM | node18 | no | vite, child_process, path, fs, url |

Type generation runs twice: `tsconfig.json` (main, module=commonjs, excludes `vite-plugin.ts` and `rpc/define.ts`) then `tsconfig.vite-plugin.json` (module=ESNext, moduleResolution=bundler, only `vite-plugin.ts`).

## RPC System

`src/rpc/define.ts` is the source of truth:
- **ServerFunctions**: `getSessions`, `saveScreenshot`, `ping` - called by browser clients
- **ClientFunctions**: `getPageContext`, `getSelectedElements`, `triggerSelection`, `captureScreenshot`, `clearSelection`, `injectCSS`, `injectJS`, `getConsole`, `ping` - called on browser

Generated files (`*.generated.ts`) must not be edited manually. Regenerate with `socketrpc-gen` after changing `define.ts`.

## REST API

All endpoints under `/api/`. Session ID required in path (use `GET /api/sessions` to discover):

| Method | Endpoint | Body/Query | Description |
|--------|----------|------------|-------------|
| `GET` | `/api/sessions` | — | List connected browser sessions |
| `GET` | `/api/sessions/:id/page-context` | — | Page URL, title, selection count |
| `POST` | `/api/sessions/:id/select` | `{mode?, selector?, selectorType?}` | Trigger feedback selection |
| `GET` | `/api/sessions/:id/feedback` | `?fields=xpath,attributes,styles,children` | Get selected feedback items |
| `DELETE` | `/api/sessions/:id/feedback` | — | Clear all selections |
| `POST` | `/api/sessions/:id/screenshot` | `{type?, selector?, quality?}` | Capture screenshot, returns file path |
| `POST` | `/api/sessions/:id/inject-css` | `{css}` | Inject CSS into page |
| `POST` | `/api/sessions/:id/inject-js` | `{code}` | Execute JS in page context |
| `GET` | `/api/sessions/:id/console` | `?clear=true` | Get captured console logs |

## Auto-inject Feedback via Hook

Add a `UserPromptSubmit` hook to `.claude/settings.json` so every user message automatically fetches current feedback, injects it into context, and clears it:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "bash -c 'PORT=${AI_ANNOTATOR_PORT:-7318}; SESSIONS=$(curl -sf http://localhost:$PORT/api/sessions); [ -z \"$SESSIONS\" ] || [ \"$SESSIONS\" = \"[]\" ] && exit 0; echo \"$SESSIONS\" | python3 -c \"import sys,json; [print(s[\\\"id\\\"])for s in json.load(sys.stdin)]\" | while read -r SID; do FB=$(curl -sf http://localhost:$PORT/api/sessions/$SID/feedback?fields=xpath,attributes); if [ -n \"$FB\" ] && [ \"$FB\" != \"[]\" ]; then PAGE=$(curl -sf http://localhost:$PORT/api/sessions/$SID/page-context); echo \"[AI Annotator Feedback] Session: $SID\"; echo \"Page: $PAGE\"; echo \"Feedback: $FB\"; curl -sf -X DELETE http://localhost:$PORT/api/sessions/$SID/feedback > /dev/null; fi; done'"
          }
        ]
      }
    ]
  }
}
```

How it works:
1. On every user message, the hook queries `GET /api/sessions`
2. For each session with feedback, it fetches `GET /api/sessions/:id/feedback` and `page-context`
3. Output is injected as additional context into the prompt
4. Feedback is cleared via `DELETE /api/sessions/:id/feedback`
5. If no sessions or no feedback, the hook exits silently (exit 0)

Set `AI_ANNOTATOR_PORT` env var if using a non-default port.

## Send to Paseo

The toolbar's "Send to Paseo" button (arrow leaving a box) starts a **new agent in a new local workspace** of the project for every click — it never writes into an existing agent. The button shows only when the `paseo` CLI and its daemon answer at server start (`isPaseoAvailable`); `paseo:status {configured}` tells the toolbar.

Flow (`sendToNewPaseoAgent` in `src/paseo.ts`), triggered by `paseo:send {elements}` with a Socket.IO ack (`{ok, error?}` becomes the toast):

1. `paseo project ls` → the project whose path is the vite root or the closest folder above it (`remit/web` → project `remit`). Without `--project`, Paseo registers `web/` as a project of its own.
2. `paseo workspace create --isolation local --path <root> --project <id>` — same folder as the dev server, so edits show live in the browser
3. `paseo run --workspace <id> --provider <p> --no-wait <prompt>` (`run` requires `--provider`). If it fails, the workspace is archived so failed clicks leave nothing behind.

- `AI_ANNOTATOR_PASEO_PROVIDER` = `provider` or `provider/model` (default `claude`, which Paseo resolves to its default model — check `paseo provider ls`)
- `AI_ANNOTATOR_PASEO_MODE` = `paseo run --mode` value (default `auto`, a Claude mode). Another provider needs its own mode id — see `paseo provider ls`
- Project root: the vite plugin spawns the server with `cwd` = its own install dir, so it passes `config.root` as `AI_ANNOTATOR_PROJECT_ROOT`; run directly, the server uses `process.cwd()`. A server shared by several vite instances keeps the first instance's root.
- The server strips `PASEO_AGENT_ID` from the env of its `paseo` calls (`paseoCliEnv`). It inherits it from the agent that started vite, and the CLI would then run every call as that agent: the workspace becomes its subagent, and the call fails with `Caller agent … not found` once the agent is closed.
- `paseo:send` refuses browser origins that are not loopback or the public address (`isTrustedOrigin`), because it starts agents. Non-browser clients send no Origin and pass.
- Every click is a fresh agent in the same folder: two agents can edit the same files at once. Use a worktree workspace if isolation matters (then the dev server will not show the change until merged).
- One send at a time, one agent per item: the button is disabled while a send runs (`paseoSending`), and once the agent starts the toolbar deselects exactly the elements it sent (`collectFeedback().selected`). Elements picked during the send stay selected; a failed send keeps everything for a retry.
- The Paseo prompt has no `DELETE /feedback` step: `DELETE` clears the whole browser selection, so an agent finishing would wipe what the user selected for the next agent.

## Browser bridge (Chrome extension + Cloudflare Worker)

Point at elements on **any** site and hand an agent a link that drives your live Chrome. Separate from the Vite plugin; nothing in `src/` depends on it.

```
proto/annotator/v1/bridge.proto   Contract (buf lint STANDARD). PanelService = extension, AgentService = agents
gen/                              TS generated from the proto, shared by server/ and extension/
server/                           Cloudflare Worker (connect-es). One Durable Object per session (src/session.ts)
extension/                        Chrome MV3 side panel (Lit). Picker reuses src/annotator/inspection.ts + src/utils/xpath.ts
```

```bash
bun run gen:proto                           # regenerate gen/ after changing the proto (needs `buf`)
bun run deploy:server                       # wrangler deploy -> https://annotator-bridge.aiocean.io
cd server && bunx wrangler dev --port 8799  # local Worker (8787 is taken by another local service)
bun run build:extension                     # -> extension/dist, load unpacked in chrome://extensions
```

- Flow: side panel `OpenSession` → keeps `Subscribe` (server stream) open → agent calls `AgentService` with `Authorization: Bearer <link token>` → the session object pushes a `Command` onto the stream → panel runs it (`chrome.tabs` / `chrome.debugger` CDP) → `Complete` answers the agent
- `GET /` is the home page for people (`server/src/home.ts`): what the bridge is, the extension download (latest release asset), install steps
- Buckets: **Copy for agent** calls `CreateBucket`, which freezes the panel's current picks into a bucket with its own link, then the panel clears them, so each agent gets its own batch. The panel's unsent picks are `PutSnips` (drafts). An agent's link sees only its bucket's snips, images and styles (`GetSession` also returns the bucket's `title`). The **Sent** list copies a link again or revokes it (`RevokeBucket`). Images and styles are dropped once no draft or bucket holds their snip (`collect` in `session.ts`)
- Copied text: the bucket's title line (first line of the first comment, else the site), a blank line, then the link. Agents name the conversation after the first line
- Tokens are `<session id>.<secret>`, one secret per bucket: the Worker routes on the Durable Object id, the object finds the bucket by its secret. The link `GET /s/<token>` returns a markdown guide with ready `curl` calls
- Agents get full control (any CDP method, any tab) through every bucket link. All links die when the panel closes (60 s grace, then an alarm wipes the session); Revoke kills one
- `wrangler dev` reports the production route host as the request origin, so local links read `http://annotator-bridge.aiocean.io/s/…`: swap in `http://localhost:8799` to call them
- Public by design: anyone can open a session; the link token is the per-share key
- Picking captures the element at once. The picker first steps aside (`stepAside` in `extension/src/picker.ts`): hides its highlight, drops its crosshair class, covers the page with an invisible shield so Chrome clears `:hover` (about 100 ms), and finishes running CSS transitions. Only then does it read the element, so the image and styles show the element at rest, not hovered
- The image: the panel runs `chrome.tabs.captureVisibleTab` and crops to the element (`extension/src/capture.ts`; no debugger attach), shows it on the pick's card and uploads it with `PutSnipImage`; `GetSession` returns it as each snip's `imageUrl`. Elements larger than the viewport are cut at its edge
- The styles: `extension/src/styles.ts` reads computed styles of the element and up to 400 elements inside it (values equal to the default, and inherited ones equal to the parent's, are dropped), `::before`/`::after` with content, CSS variables resolved at the element, the web fonts in use and the page's stylesheet URLs. The panel uploads them with `PutSnipStyles`; agents read them with `GetSnipStyles` when a snip has `hasStyles`. About 25 KB per pick. Cross-origin stylesheets cannot be read from the page, so their `@font-face` `src` stays empty
- Session state (drafts, buckets, styles) lives in the object's memory; images (agent screenshots, last 50, and one per snip, dropped with the snip) go to its SQLite storage in 1.5 MB chunks (rows max out at 2 MB). A deploy restarts objects, so open panels show "Session ended" and start a new one
- `enable_request_signal` makes a closed panel's stream abort at once, so `panelConnected` flips within a second
- Domain: Worker route `annotator-bridge.aiocean.io/*` on zone `aiocean.io` over an existing proxied DNS record. `annotator.aiocean.io` is the landing page. The wrangler login has `zone (read)` only: it cannot create or delete DNS records
- The picker bundle must stay dependency-light (it is injected into every page you pick on): it imports `extension/src/protocol.ts`, never zod

## Gotchas

- **Two tsconfigs**: `tsconfig.json` uses `module: commonjs` (server code), `tsconfig.vite-plugin.json` uses `module: ESNext` (vite plugin needs ESM). Both needed for type generation
- **tsconfig.json excludes**: `src/rpc/define.ts` and `src/vite-plugin.ts` are excluded from main tsconfig
- **Vite plugin is dev-only**: `apply: 'serve'` means it does nothing during `vite build`
- **Source location injection**: `data-source-loc` attributes injected into HTML elements via MagicString regex transform (controlled by `injectSourceLoc` option, default true)
- **SSR support**: Vite plugin intercepts HTML responses via middleware (patches `res.write`/`res.end`) for frameworks like Nuxt
- **Server detection**: Plugin checks `/health` endpoint before spawning to avoid duplicate servers
- **Screenshots saved to tmpdir**: `$TMPDIR/ai-annotator-screenshots/screenshot-{timestamp}-{random}.webp`
- **Every feedback item carries a screenshot**: Copy, Send to Claude, and `GET /feedback` all go through the toolbar's `collectFeedback()`, which captures each selected element, stores it via the `saveScreenshot` RPC, and sets `imagePath`. A failed capture leaves that item without `imagePath` and the toast reports the count
- **Regenerate RPC with the pinned generator**: `bunx socketrpc-gen@4.0.0 ./src/rpc/define.ts` — newer majors rename the generated API
- **Console capture**: Browser toolbar monkey-patches `console.*` methods, buffers max 1000 entries (trims to 500)
- **Default port**: 7318. Configurable via `--port`, `INSPECTOR_PORT`, or `PORT` env vars
- **Socket.IO max buffer**: 50MB (`maxHttpBufferSize`) for large screenshots
- **Build scripts are CJS**: `scripts/build-*.js` use `require()`, not ESM imports

## Conventional Commits

```
feat(plugin): add new feature
fix(server): handle disconnection
```

Scopes: `plugin`, `server`, `toolbar`, `build`, `rpc`
