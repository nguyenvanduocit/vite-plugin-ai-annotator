# Pick Buckets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "Copy for agent" turns the side panel's current picks into a bucket with its own link and clears the panel, so each agent gets only its batch.

**Architecture:** The bridge contract gains `CreateBucket` / `RevokeBucket`; the session Durable Object keeps unsent picks (`drafts`) and a map of buckets, each with its own link secret, and scopes every agent call to the caller's bucket. The side panel sends picks into a bucket, keeps a "Sent" list with copy-again and revoke, and drops the single session link.

**Tech Stack:** protobuf + buf (connect-es codegen), Cloudflare Worker + Durable Object (`server/`), Chrome MV3 side panel in Lit (`extension/`).

**Spec:** `docs/superpowers/specs/2026-12-09-pick-buckets-design.md`

## Global Constraints

- Work on branch `feat/pick-buckets`. It starts from master plus the uncommitted `extension/src/sidepanel.ts` and `README.md` changes (title line on copy, Esc in panel, label line removed); those ship with this work.
- Link token format stays `<session id>.<secret>` (`server/src/token.ts`); one secret per bucket.
- Copied text: `"<title>\n\nMy picks and live browser: <link>"`. Title: first line of the first non-empty comment, cut at 80 chars + `…`; else `Look at what I picked on <host>`; else `Work in my browser` (already `titleFor` in `sidepanel.ts`).
- Empty buckets are allowed (browser control only). No bucket limit. All links die with the session (60 s grace), as today.
- Commit messages: conventional, scopes from `CLAUDE.md` (`server`, `toolbar`, `build`…). Never write the literal breaking-change phrase in a body.
- Verification follows the user's rule: prove it on the real surface (curl against `wrangler dev`, the built extension in a browser), no new test files.
- Gate per task: `bun run typecheck` green for the scopes touched (Task 1 may leave `extension/` red until Task 2; say so in the commit body).

## Review Focus

1. Double click on **Copy for agent** → must create one bucket, not two (button disabled while sending). Pinned in Task 2 Step 4.
2. An agent asks for a snip image or styles from another bucket → `404` / `not_found`. Pinned in Task 1 Step 5.
3. A revoked link → `GetSession` `unauthenticated`, guide page `404`; other links keep working. Pinned in Task 1 Step 5.
4. Image upload that finishes after the pick was sent → still served through the bucket link. Pinned in Task 1 Step 5 (upload after `CreateBucket` + `PutSnips []`).
5. `CreateBucket` fails (server down) → picks stay in the panel, error shown. Pinned in Task 2 Step 4.

---

### Task 1: Contract and server

**Files:**
- Modify: `proto/annotator/v1/bridge.proto`
- Regenerate: `gen/annotator/v1/bridge_pb.ts` (`bun run gen:proto`)
- Modify: `server/src/session.ts`, `server/src/guide.ts`, `server/src/home.ts`

**Interfaces:**
- Produces (proto, used by Task 2):
  - `rpc CreateBucket(CreateBucketRequest) returns (CreateBucketResponse)`; `CreateBucketRequest { string title = 1; repeated Snip snips = 2; }`; `CreateBucketResponse { string bucket_id = 1; string link = 2; }`
  - `rpc RevokeBucket(RevokeBucketRequest) returns (RevokeBucketResponse)`; `RevokeBucketRequest { string bucket_id = 1; }`; `RevokeBucketResponse {}`
  - `OpenSessionResponse { string panel_secret = 1; reserved 2; reserved "link"; }`
  - `GetSessionResponse` adds `string title = 3;`
  - Removed: `RotateLink`, `RotateLinkRequest`, `RotateLinkResponse`.

- [ ] **Step 1: Branch**

Run: `git switch -c feat/pick-buckets` — Expected: the two uncommitted files come along (`git status` shows them modified).

- [ ] **Step 2: Change the proto and regenerate**

Edit as in Interfaces; comment `CreateBucket` ("Freezes the given picks into a bucket with its own agent link") and `PutSnips` ("The panel's picks not yet sent"); update the `AgentService.GetSession` comment to "The picks in this link's bucket, plus whether the panel is open".
Run: `bun run gen:proto && cd proto && buf lint` — Expected: no output from lint; `rg -n "createBucket|CreateBucketRequestSchema" gen/` finds the new symbols, `rg -n RotateLink gen/` finds none.

- [ ] **Step 3: Session object**

In `server/src/session.ts`:
- Replace `linkSecret` and `snips` with `private drafts: Snip[] = []` and `private readonly buckets = new Map<string, Bucket>()` where `interface Bucket { secret: string; title: string; snips: Snip[] }`, keyed by `crypto.randomUUID()`.
- `private bucketFor(secret: string): Bucket | undefined` — loop with `sameSecret`.
- `private authorizeAgent(context): Bucket` — throws `unauthenticated` "unknown or revoked link" when no bucket matches.
- `private linkUrl(bucket: Bucket): string` → `${origin}/s/${ctx.id}.${bucket.secret}`.
- `private collect(): void` — kept ids = `drafts` ∪ every bucket's snips; delete `snip_chunks` blobs and `styles` entries outside it. Called at the end of `putSnips` and `revokeBucket` (replaces the inline loop in `putSnips`).
- `createBucket`: authorize panel, store `{ secret: randomSecret(), title, snips }`, return `{ bucketId, link }`.
- `revokeBucket`: authorize panel, `NotFound` if unknown id, delete, `collect()`.
- `open()`: returns `{ panelSecret }` only. `rotateLink` handler removed. `alarm()`: `drafts = []`, `buckets.clear()`.
- `getSession`: snips and `title` of the caller's bucket; `imageUrl` built from `linkUrl(bucket)`.
- `getSnipStyles`: `NotFound` unless `snipId` is in the caller's bucket.
- `fetch` link paths: resolve the bucket from the token secret (404 "unknown or revoked link" if none); `/snips/<id>.png` served only when `id` is in that bucket; `/shots/` unchanged (any live bucket).

- [ ] **Step 4: Guide and home page**

`server/src/guide.ts`: after the intro, one sentence: "These are the snips the user gave you; other agents get their own links with their own snips." `server/src/home.ts:41-46`: the panel no longer shows a link on open — step text becomes "pick elements, then click **Copy for agent**: each copy is a new link holding those picks", and the footer "The link works only while the side panel is open, and **Revoke** in the Sent list kills one link."
Run: `bunx tsc -p server/tsconfig.json` — Expected: no errors.

- [ ] **Step 5: Verify on a local Worker**

Start `cd server && bunx wrangler dev --port 8799` in the background. With a shell script in `/tmp` (not committed; finish within the 60 s grace since no Subscribe stream is open), drive Connect JSON calls (`POST /annotator.v1.<Service>/<Method>`, `Content-Type: application/json`, `Authorization: Bearer <token>`):
1. `OpenSession {}` → has `panelSecret`, no `link`.
2. `PutSnips` with snips `a`, `b`, `c`; `PutSnipImage {snipId:"a", png:<base64 of any bytes>}`; `PutSnipStyles` for `a`.
3. `CreateBucket {title:"one", snips:[a]}` → link L1; `CreateBucket {title:"two", snips:[b]}` → L2; `PutSnips {snips:[c]}`.
4. `PutSnipImage {snipId:"b"}` (lands after the send).
5. `GetSession` with L1's token → `title:"one"`, exactly snip `a` with `imageUrl` and `hasStyles:true`. With L2 → exactly `b`, with `imageUrl`.
6. `GET <L1>/snips/b.png` → 404; `GET <L1>/snips/a.png` → 200; `GetSnipStyles {snipId:"a"}` with L2 → `not_found`.
7. `RevokeBucket {bucketId: <L1's id>}` → `GetSession` with L1 → `unauthenticated`; `GET <L1>` → 404; `GET <L2>` → 200 guide.
8. `CreateBucket {title:"Work in my browser", snips:[]}` → `GetSession` returns `snips: []`.
Expected: every check prints as stated. Stop the dev server and delete the script.

- [ ] **Step 6: Commit**

```bash
git add proto gen server
git commit -m "feat(server): give each batch of picks its own agent link"
```
Body: one line saying the side panel is updated in the next commit.

---

### Task 2: Side panel

**Files:**
- Modify: `extension/src/bridge.ts`, `extension/src/sidepanel.ts`, `README.md:105-113`, `CLAUDE.md` (Browser bridge section)

**Interfaces:**
- Consumes: Task 1 proto (`client.createBucket`, `client.revokeBucket`, `OpenSessionResponse` without `link`).
- Produces in `bridge.ts`: `Bridge` loses `link` and `rotateLink`; gains `createBucket(title: string, snips: Snip[]): Promise<{ bucketId: string; link: string }>` and `revokeBucket(bucketId: string): Promise<void>`.

- [ ] **Step 1: Bridge client**

Change `Bridge` and `openBridge` as in Interfaces.

- [ ] **Step 2: Panel state and actions**

In `sidepanel.ts`:
- `interface SentBucket { id: string; title: string; link: string; count: number }`; `@state() private sent: SentBucket[] = []` (newest first); `@state() private sending = false`; `@state() private copiedKey: string | undefined` (`'send'` or a bucket id, cleared after 1600 ms). Remove `link`, `copied`, `rotate()`, `copyLink()`.
- `agentPrompt(title: string, link: string): string` (title computed once by `titleFor(this.snips)` and stored on the bucket).
- `private async send(): Promise<void>` — guard `sending`; `createBucket(title, this.snips)`; on success write the clipboard, prepend to `sent`, revoke every image object URL, `images = new Map()`, `setSnips([])`, set `copiedKey = 'send'`; on failure set `this.error = "Couldn't make a link. Your picks are still here; try again."` and keep picks. `finally sending = false`.
- `private async copySent(bucket: SentBucket)` — clipboard `agentPrompt(bucket.title, bucket.link)`, `copiedKey = bucket.id`.
- `private async revokeSent(id: string)` — `revokeBucket(id)`, then remove the row (log errors like the other calls).
- `connect()`: reset `sent = []` (the old session's links are dead).

- [ ] **Step 3: Render**

- Share section: one primary button **Copy for agent** (`Copied` while `copiedKey === 'send'`), disabled when `status !== 'live' || sending`. Remove the rotate icon button and `.share-row`. Note: "Each copy is a new link holding the picks below. It can read them and control this browser until you revoke it or close this panel."
- Below the share section, only when `sent.length > 0`: `<details class="sent"><summary>Sent (n)</summary><ul>` rows: title (one line, ellipsis), `n pick(s)` muted, a **Copy** text button (`Copied` while its id is `copiedKey`), an icon button with `icon.close`, `title="Revoke link"` `aria-label="Revoke link"`. Style to match `.server` / `.card` tokens already in the file.
- Remove the now-unused `icon.refresh`.
Run: `bun run typecheck && bun run build:extension` — Expected: no errors.

- [ ] **Step 4: Verify in a browser**

Start `wrangler dev --port 8799` (as Task 1). Launch the built extension: `agent-browser --extension extension/dist` (skill `agent-browser-cloak`), open `chrome-extension://<id>/sidepanel.html`, set Server to `http://localhost:8799`. Open a second tab with any page. Feed two picks through the panel component in the panel tab (`document.querySelector('annotator-panel')` — call its pick handling the way `onMessage` does, with a tab id and a comment), then:
1. Click **Copy for agent** twice quickly → `Sent (1)`, the panel shows no picks, the clipboard text starts with the first comment's first line and contains one link (read via `navigator.clipboard.readText()` or the link in the Sent row).
2. `curl` `GetSession` with that link → exactly the two picks.
3. Add one pick, copy → `Sent (2)`; its link returns only the new pick.
4. Revoke the first row → row gone; its link → `unauthenticated`; the second link still answers.
5. Stop `wrangler dev`, add a pick, click **Copy for agent** → error text shown, the pick stays.
6. Screenshot the panel with the Sent list open for the summary.
Expected: as stated. Stop everything started.

- [ ] **Step 5: Docs**

`README.md` step 5: "Click **Copy for agent** and paste it to your agent. Each copy makes a new link that holds the picks you had, then clears them, so your next picks go to your next agent. The copied text starts with a title (your first comment's first line). The **Sent** list lets you copy a link again or revoke it." `CLAUDE.md` Browser bridge: replace the "New link revokes it" bullet and the token bullet with: tokens are `<session id>.<bucket secret>`; each `CreateBucket` freezes picks into a bucket with its own link; agents see only their bucket's snips, images and styles; `RevokeBucket` kills one link; images and styles are dropped once no draft or bucket holds them.
Run: `rg -n "New link|RotateLink|rotateLink|Copy link for agent" README.md CLAUDE.md server extension/src` — Expected: no matches.

- [ ] **Step 6: Commit**

```bash
git add extension/src README.md CLAUDE.md docs/superpowers
git commit -m "feat(toolbar): send each batch of picks to its own agent"
```
Body mentions Esc in the panel and the removed label line (from the base changes).

---

### Task 3: Release (end to end, user-approved)

- [ ] **Step 1: Pre-mortem** — most likely incident: the server deploy breaks the installed extension before the new zip exists. Order below makes the zip exist first.
- [ ] **Step 2: Merge and push** — `git switch master && git merge --no-ff feat/pick-buckets && git push`. Verify: `git log origin/master -1` shows the merge.
- [ ] **Step 3: Wait for the release** — watch `gh run list --workflow release.yml -L 1` until `completed success`; then `gh release view --json tagName,assets` lists `ai-annotator-chrome-extension.zip` under the new tag.
- [ ] **Step 4: Deploy the server** — `bun run deploy:server`. Verify: `curl -s https://annotator-bridge.aiocean.io/annotator.v1.PanelService/OpenSession -H 'Content-Type: application/json' -d '{}'` returns `panelSecret` and no `link`; a `CreateBucket` with that secret returns a `link` whose `GET` returns the guide.
- [ ] **Step 5: Hand-off** — tell the user to download the new zip and reload the unpacked extension; delete branch `feat/pick-buckets`.
