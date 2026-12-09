# Pick buckets: one batch of picks per agent

## Intent

The user runs several agents at the same time, each on a different feature in a different part of a
site. They pick elements continuously: a few for agent 1, copy, a few for agent 2, copy, and so on.
Today the side panel has one link per session and every agent reading it sees every pick, so batches
meant for different agents mix. Copying should hand the current picks to one agent and clear them
from the panel, so the next picks start a fresh batch.

## Goals

- "Copy for agent" turns the panel's current picks into a **bucket**: a fixed batch with its own link.
  The panel then shows no picks; the next picks start the next bucket.
- A bucket's link returns only that bucket's picks (`GetSession`), their images and their styles.
- Every bucket link controls the browser (tabs, CDP, screenshots) while the panel is open, as today.
- The copied text starts with a title line (first line of the bucket's first comment, else
  `Look at what I picked on <host>`, else `Work in my browser`), then the link, so the agent's
  conversation is named after the task.
- The panel keeps a collapsed **Sent (n)** list: each bucket's title, pick count, **Copy** again,
  and **Revoke** (kills that link only).

## Non-goals

- Adding picks to a bucket after it is sent, or editing its comments. A bucket is a snapshot.
- Buckets outliving the panel. All links still die when the panel closes (60 s grace), as today.
- Re-uploading images and styles of unsent picks after a session restart (an existing limitation).

## Anti-goals

- An agent seeing another agent's picks through its link.
- Sending picks that then lose their image or styles on the server (today, removing a pick from the
  panel deletes its image and styles: `server/src/session.ts` `putSnips`).

## Approaches considered

| | How | Trade-off |
|---|---|---|
| **A. Bucket = its own link (chosen)** | Copy creates a bucket on the server with its own secret; the link returns only that bucket. | Matches "one agent, one batch"; per-link revoke. Proto, server and panel all change. |
| B. Everything in the clipboard | Copied text holds all pick data plus the one shared link; panel clears. | Least server work, but `GetSession` still shows every batch to every agent; long paste. |
| C. Shared link + bucket id | One link; agents pass a bucket id to `GetSession`. | Less work than A, but separation only holds if the agent obeys. |

The user picked A.

## Design

### Contract (`proto/annotator/v1/bridge.proto`)

- `PanelService.CreateBucket(CreateBucketRequest { string title; repeated Snip snips })`
  → `CreateBucketResponse { string bucket_id; string link }`. Empty `snips` is allowed: a link that
  only drives the browser.
- `PanelService.RevokeBucket(RevokeBucketRequest { string bucket_id })` → `{}`.
- Remove `RotateLink` and `OpenSessionResponse.link`: per-bucket links and revoke replace them.
  (Reserve the removed field number.)
- `PutSnips` keeps its shape; it now means "the panel's picks not yet sent".
- `GetSessionResponse` gains `string title` (the bucket's title).
- Regenerate `gen/` with `bun run gen:proto`.

### Server (`server/src/session.ts`)

- State: `drafts: Snip[]` (what `PutSnips` sends) and `buckets: Map<bucketId, { secret, title, snips }>`.
- Link token stays `<session id>.<secret>`; the secret now belongs to one bucket. `authorizeAgent`
  resolves the bucket whose secret matches (constant-time compare per bucket) and every
  `AgentService` handler works on that bucket.
- `CreateBucket`: new random `bucketId` and secret, store `{ title, snips }`, return its link.
  The panel then sends `PutSnips` without those picks.
- Images and styles stay keyed by snip id. One collection rule, run after `PutSnips` and
  `RevokeBucket`: drop images and styles of ids in neither `drafts` nor any bucket.
- `GET /s/<token>` (guide) and `/s/<token>/snips/<id>.png` resolve through the bucket; a snip image
  is served only if the snip is in that bucket. Agent screenshots (`/shots/`) stay session-wide,
  readable by any live bucket link (their ids are random).
- `alarm()` clears `drafts` and `buckets` along with everything else.

### Guide (`server/src/guide.ts`)

Says the snips are the batch the user gave this agent; other agents have their own links.

### Panel (`extension/src/sidepanel.ts`, `bridge.ts`)

- Primary button **Copy for agent** (enabled while live): `CreateBucket(title, snips)`, write
  `"<title>\n\nMy picks and live browser: <link>"` to the clipboard, move the bucket to the Sent
  list, clear the picks (and revoke their object URLs). Toast-like label "Copied" as today.
- **Sent (n)** `<details>` under the share button: rows of title, "n picks", Copy, Revoke.
- Remove the "New link" (rotate) button. The note becomes: each copied link controls this browser
  until you revoke it or close the panel.
- A new session (expired → "Start a new session") empties the Sent list; its links are dead.

### Docs

Update `README.md` (extension steps), `CLAUDE.md` (Browser bridge section: link per bucket, revoke),
and `server/src/home.ts` ("New link revokes it" → Revoke per link).

## Constraints

- Deploying the server and the extension go together: an older extension reads
  `OpenSessionResponse.link` and calls `RotateLink`, which no longer exist, so it shows no link until
  updated to the new release zip.
- The picker bundle stays dependency-light (unchanged here).

## Release (decided by the user: end to end)

1. Verify locally: `bunx wrangler dev --port 8799` in `server/`, the unpacked `extension/dist` pointed
   at it, two buckets created, each link's `GetSession` returns only its picks, Revoke kills one link.
2. Merge to `master` with conventional commits (no literal breaking-change phrase in bodies), push.
3. Wait for the `Release` workflow and confirm the new release has `ai-annotator-chrome-extension.zip`.
4. `bun run deploy:server`, then confirm the live server answers `CreateBucket`.
5. Tell the user to install the new zip: the installed extension stops working against the new server.

## Starting point

The uncommitted changes in `extension/src/sidepanel.ts` and `README.md` come from earlier in the same
conversation and are the base: `titleFor` / `agentPrompt` (the title rule above), Esc stops picking
when focus is in the panel, and the element-label line removed from pick cards. They ship with this
feature.

## Calls made while writing this (correct if wrong)

- The panel sends `PutSnips` only after `CreateBucket` succeeds, so the collection rule never sees a
  sent pick in neither list.
- An image or styles upload that lands after its pick was sent is kept: its id belongs to a bucket.
- Revoking a bucket removes its row from the Sent list.
- No limit on the number of buckets per session.

## Left to the builder

- Exact names of panel methods and CSS.
- Whether `CreateBucket` and the following `PutSnips` are one round trip or two.
