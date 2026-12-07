# Fork maintenance guide (DPhi-Space/docmost)

This repo is a **fork** of [`docmost/docmost`](https://github.com/docmost/docmost) with a
small stack of features added on top of a **pinned upstream release tag**. Read this before
touching the git base, the lockfile, CI, or the collaboration/editor code.

## ⚠️ The one rule: base on release TAGS, never upstream `main`

The fork's `main` = an upstream **release tag** (currently `v0.98.1`) + our feature commits,
rebased on top. **Do not rebase onto `upstream/main`.**

Why: unreleased upstream `main` can carry regressions no release has fixed yet. It did once: the
Hocuspocus **v4 collab upgrade** (`upstream a55057db`, PR docmost#2351, with the shared-socket
refcount in `collab-socket.ts`) made pages wipe their content to empty on navigation/reload
(**docmost#2353**), and the fork sat on `v0.95.0` until upstream closed it with PR docmost#2373
("fix: placeholder bug", in v0.96.0). Later releases still contain `a55057db` and
`collab-socket.ts`, so they are no longer the red flag — the reproduction below is. On the
`v0.97.0` base, plain upstream and the rebased fork were soak-tested with it (two tabs, ~450
sidebar switches, ~140 typed inserts, hard reloads, offline switch off and on, a DB trigger
logging every `pages` write): 0 shrinks, every edit persisted, 0 server errors. v0.98 replaced
the editor's local persistence (`PageDraftCache`, see **Offline editing**), so that result does
not carry over — run the reproduction on every base change.

## Our feature commits (the fork's delta)

On top of the `v0.98.1` base:

- `feat: custom slugs for shared public pages (#4)` — public-share routing + slug migration
- `feat: D2 diagram rendering (#5)` — client-only, `d2` code-block language (schema-neutral).
  Upstream's `code-block-view.tsx` now tracks selection (and hides the source) only for mermaid
  (`isMermaid`); the fork replaces that with `isDiagram` = mermaid or `d2`.
- `local docker compose` — `docker-compose.local.yml` for local build/run
- `feat: enable API keys / REST API (#6)` — native (non-EE) api-key backend (`core/api-key`).
  Since v0.98 it implements upstream's key **scopes**: `validateApiKey` returns `{ user, workspace,
  apiKey: { id, scopes } }`, the shape upstream's `JwtAuthGuard` reads — **without
  `apiKey.scopes` every key request is refused**, REST and `/mcp` alike (`fork-v0.98.1-1` shipped
  exactly that; pinned by `api-key-scope-enforcement.spec.ts`, real strategy → real guard). Create
  stores the client's `scopes` (write implies read; omitted ⇒ read+write) as a **plain array**:
  postgres.js serializes jsonb itself, and `JSON.stringify` would store a jsonb string.
  `expiresAt` is required and at most 3 years ahead, like the client. Create, rename and revoke
  are `@RequireSessionAuth()`, so a leaked key cannot mint keys that outlive its revocation. A
  read-only key reaches only routes marked `@ApiKeyScope('read')` / `@OAuthScope('read')`, listed
  in `common/guards/api-key-read-routes.spec.ts`; the fork's own marked routes are `/mcp`,
  `POST /templates`, `POST /templates/info`, `POST /personal-space/info` and `POST /docx-export`.
  Mark any new fork read route and add it to that list.
- `feat: unlock natively-implemented EE feature flags (#8)` — flips license flags whose
  enforcement already ships natively (see `license-check.service.ts` `FORK_ENABLED_FEATURES`)
- `fix: D2 diagram rendering — serialize shared instance + readable compile errors (#7)`
- `ci: publish fork image to GHCR` — `.github/workflows/fork-image.yml`
- `feat: native read-only MCP server (#10)` — native (non-EE) space-scoped MCP backend
  (`core/mcp`) served at top-level `/mcp`, authenticated with a workspace API key (reuses
  `JwtAuthGuard`). Read-only tools only; every space-touching tool enforces space membership via
  `SpaceAbilityFactory` before calling the backing service. Unlocks `Feature.MCP` in
  `FORK_ENABLED_FEATURES`. Does not touch the collaboration/persistence path.
- `feat: MCP page writes (#15)` — adds `create_page` / `update_page` / `delete_page` to the same
  module (see **MCP write surface** below). Also does not touch collaboration/persistence.
- `feat(offline): service worker + PWA app shell (#17)`, `persist React Query cache (#18)`,
  `allow editing offline on previously-synced pages (#19)` and `background sync of offline edits
  on reconnect (#20)` — see **Offline/PWA** below. #17/#18 touch nothing on the collaboration
  path; **#19 and #20 are the fork's deliberate exception**: a small patch to `page-editor.tsx`
  that is re-implemented by hand whenever upstream reshapes that file, plus a background push that
  drives upstream's `PageDraftCache`. On v0.98.1 both were rebuilt on upstream's per-user draft
  cache: `feat(offline): re-port offline editing onto upstream's per-user draft cache`,
  `announce refused edits and offer the user's version as a download` and `push offline edits
  from upstream's draft journals in the background`.
- `fix(offline): detect offline by reachability, not navigator.onLine` — the whole of #18–#20
  turned on `navigator.onLine`, which reports `true` with no network at all whenever a VPN
  interface is up, so offline editing did not work on a real deployment. See **Detecting offline**
  below. Zero `apps/server/` changes.
- `feat(offline): attachment upload outbox (#21)` — Excalidraw saves and pasted/dropped media
  while the server is unreachable, replayed through the #20 manager; plus self-hosted Excalidraw
  fonts and `navigator.storage.persist()`. See **Attachment upload outbox** below. On v0.98.1 the
  Excalidraw half was re-ported onto upstream's diagram versions (`feat(offline): queue Excalidraw
  saves as diagram versions while offline`). Zero `apps/server/` changes; the call-site delta is
  `editor-paste-handler.tsx`, `use-diagram-draft.tsx` and `use-diagram-editor.ts`, each importing
  one `features/offline` module.
- `spike: vim keybindings (#26)` — client-only modal editing in the page editor, off by default
  behind a user preference (see **Vim keybindings** below). Server delta is one DTO field and one
  `updatePreference` branch.
- `feat: native personal spaces` — the two endpoints the shipped client already calls
  (`core/personal-space`), letting a MEMBER own exactly one space (see **Personal spaces** below).
  Unlocks `Feature.PERSONAL_SPACES` in `FORK_ENABLED_FEATURES`. No client changes, no schema
  changes, no permission-model changes.
- `fix(mcp): keep the native MCP server on @modelcontextprotocol/sdk v1` — see **MCP write
  surface** below.
- `fix(offline): stop a tokenless provider's queued Close from closing the authenticated
  provider (#19)` — the fork's `@hocuspocus/provider` vendor patch; see **Offline editing** below.
- `feat: native OIDC sign-in (#66)` — one env-configured OIDC provider (`core/oidc`), our own
  "Sign in with SSO" button and RP-initiated logout; no EE endpoints, no `auth_providers` rows, no
  migration. See **Native OIDC sign-in** below.
- `fix(templates): serve the v0.98 template client natively` — see **Templates** below.
- `feat: unlock export controls`, `feat: native DOCX page export`, `feat: native access overview
  endpoints`, `feat: native announcements backend` — see the sections of the same names below.
  Each is a server module (or route) behind the shipped EE client plus one flag in
  `FORK_ENABLED_FEATURES`; no client, schema or dependency changes.
- other commits not mentioned here

Dropped in the v0.98.1 rebase because upstream now covers them: native comment resolution
(upstream moved `POST /comments/resolve` into core in v0.98.0), the destroyed-title-editor fix
(upstream rewrote `saveTitle`) and the diagram save-failure / dangling-attachment repairs (see
**Diagram attachments** below).

With the documented exception of #19/#20 and the `@hocuspocus/provider` patch, none of these
touch the collaboration/persistence/page-load path — that's what keeps upstream adoption
low-conflict.

## Diagram attachments (drawio + Excalidraw)

Upstream v0.98 rewrote diagram editing (`features/editor/components/common/use-diagram-editor.ts`,
server `core/attachment/services/diagram-draft.service.ts`): a save publishes a **new numbered
diagram version** (a new attachment id, `uploadFile(file, uploadTarget, { type,
previousAttachmentId, publishId })`) instead of overwriting in place, pasted diagrams are
re-uploaded as their own copy, failed saves are reported, and a failed scene load refuses to open
the editor ("Could not load diagram"). The fork's save-failure and dangling-id repairs
(`drawio-menu.tsx`, `excalidraw-menu.tsx`, `attachment-repair.ts`) were therefore deleted: an
attachment is never overwritten, so the overwrite 404/400 they repaired cannot occur, and an
Excalidraw placeholder whose outbox record is lost now publishes as a new diagram.

Still true and not fixed here: **copying a page to another space** mints a new attachment id for
every diagram, rewrites the node, then copies the files in a best-effort loop whose failures only
reach the server log (`page.service.ts`, `//TODO: best to handle this in a queue`); it also skips
any attachment whose row `pageId` is not a copied page, and the storage drivers' `copy()` is a
silent no-op when the source is missing. Such a copy points at nothing, and opening it for editing
fails with "Could not load diagram". Fixing the loop means editing upstream server code.

## MCP write surface (`core/mcp`, issue #15)

The MCP server exposes nine read tools plus three write tools: `create_page`, `update_page`
(append / prepend / replace, **append is the default**) and `delete_page` (trash only —
permanent deletion is never exposed over MCP). They reuse `PageService.create/update/removePage`;
no new content handling exists in the MCP module.

**Two switches, not one.** `settings.ai.mcp` turns the endpoint on; `settings.ai.mcpWrite`
(new, defaults to **off**, so existing workspaces stay read-only after upgrade with no
migration) turns the write tools on. Both live under the same settings namespace, are written
by `WorkspaceService.updateWorkspace` via `updateAiSettings`, and are licence-gated on the same
`Feature.MCP`. The client switch pair is in `apps/client/src/ee/ai/components/mcp-settings.tsx`.

**A third gate: the API key's scope.** The `/mcp` handlers are API-key *read* routes, so read-only
keys get in. `McpController` passes the key's scopes (`undefined` for a cookie session) to
`buildServer`, which registers the write tools only when `settings.ai.mcpWrite` is on **and** the
key holds `write`; `requireWriteEnabled` re-checks both on every write call. `get_page` /
`get_comments` use `PageAccessService.validateCanView` (page-level restrictions, as REST), and
every MCP page lookup reports a trashed page as not found — deliberately unlike REST
`/pages/info`, which serves the trash UI.

**Where enforcement lives.** Both layers are inside `McpService` — deliberately *not* in
`McpController` — because the service's public tool methods are the only tested seam
(`mcp.service.spec.ts` constructs the service directly with positional doubles):
1. `buildServer` registers the three write tools only when the flag is on, so a read-only
   workspace's `tools/list` contains only the nine read tools.
2. Each write method re-checks the flag (`requireWriteEnabled`), which is what makes the switch
   a real kill switch for already-open connections.

**Authorization** is one delegation to `PageAccessService.validateCanEdit`, which already folds
space membership, page-level restrictions **and the fork's page lock** into one answer. Do not
add a separate lock check — a second one would be a second place for lock semantics to drift.
Creation uses the web app's split gate (parent page ⇒ edit on the parent; space root ⇒ space-level
`Create`/`Page`). Cross-workspace targets report *not found*, never *forbidden*.

**Redis requirement.** `PageService.updatePageContent` routes content through
`CollaborationGateway.handleYjsEvent`, which is a **silent no-op** when `COLLAB_DISABLE_REDIS=true`
(the promise resolves, nothing is written). `McpService.updatePage` therefore refuses with a
`ServiceUnavailableException` before attempting a *content* update. Title/icon-only updates and
`create_page` are unaffected — creation writes its ydoc directly in `PageService.create`.
**The REST API has the identical silent no-op and is left as-is**: fixing it at the gateway would
mean editing collaboration code, which is the one area this fork keeps untouched.

**SDK version.** `core/mcp` is written against `@modelcontextprotocol/sdk` v1 (`McpServer`,
`StreamableHTTPServerTransport` on the raw Node request). Upstream replaced it in v0.97.0 with v2
`@modelcontextprotocol/server@2.3.1`, which only EE uses, so the fork re-adds `sdk@1.32.1`
(upstream's last v1) plus the two overrides upstream kept for its transitive deps
(`express-rate-limit 8.2.2`, `ip-address 10.7.3`). Porting to v2 (already in the tree) means a
Fastify ↔ web-standard `Request`/`Response` adapter in `mcp.controller.ts` and re-checking the
tool registration in `mcp.service.ts` — deferred, not rejected. No advisory-database check was
run on the v1 dependency tree.

## Offline/PWA (`apps/client/src/features/offline`, issues #17–#20)

Phase 1a of the offline plan (tracking issue #22): a service worker that makes the **app shell**
(JS/CSS/fonts/icons/locales) load with no network. Data persistence is #18, offline editing is
#19, background sync is #20 and the attachment upload outbox is #21, all below. Nothing in
**this** sub-section touches `apps/server/` or the collaboration/persistence path — the whole
feature makes zero server changes, and only #19/#20 touch collaboration-adjacent client code.

**Hand-rolled, not `vite-plugin-pwa`.** `vite-plugin-pwa` 1.3.0 does install and build fine on
this base (its peer range includes `vite ^8`, and `injectManifest` works under rolldown — both
verified). It was still not adopted, for three reasons: workbox precaching is **all-or-nothing**
over a filename glob, which here means a ~20 MB manifest dominated by the 8 MB D2 WASM chunk, so
one failed request leaves the worker permanently un-activated and the app with *no* offline
support; the glob sees only content-hashed file names, whereas "the mermaid and D2 chunks" can
only be identified reliably from the **module graph**; and it costs +55 packages / +712 lockfile
lines in a repo where the lockfile is load-bearing. The replacement adds **zero dependencies**.

- `build/precache-manifest.ts` — pure classification of the finished bundle into `core`
  (required, fetched during `install`: entry + its static import closure + their CSS + woff2
  fonts + icons + `manifest.json`) and `optional` (best effort, warmed after activation: the
  diagram renderers, Excalidraw's Latin fonts). Splitting the two is the whole point: a flaky
  network must not be able to prevent activation. Measured on v0.98.1 (`vite build`): **133 core
  (3.43 MB) / 88 optional (9.39 MB)**.

  Selection is by **module id**, never by file name, because rolldown emits opaque hashed chunks.
  `OPTIONAL_MODULE_MARKERS` names the libraries **and our own lazy wrapper chunks**
  (`code-block/mermaid-view`, `code-block/d2-view`). The wrappers are what the app actually
  imports; caching a library without its wrapper fails offline with `Failed to fetch dynamically
  imported module`. Since v0.98 mermaid blocks render through `pele/lazy` (one chunk per diagram
  type), so the library marker is `/node_modules/pele/dist/esm/`, **not** a bare
  `/node_modules/pele/`: Excalidraw's mermaid converter bundles its own `pele` through the main
  entry (`pele/dist/pele.js`), and a bare marker would sweep that converter chunk in too. Do
  **not** replace this with a reverse walk of the import graph, for the same reason in general:
  diagram libraries share modules with unrelated lazy features, so walking backwards drags those
  in (measured on v0.97.0: 56 entries → 122, all of Excalidraw and its locale chunks).
  `unmatchedOptionalMarkers()` makes the build **warn** when a marker matches nothing.
- `build/service-worker-plugin.ts` — the Vite plugin. Classifies in `generateBundle`, then in
  `closeBundle` runs a second isolated Vite build that compiles `sw/sw.ts` into a classic IIFE.
- `sw/routes.ts`, `sw/cache-policy.ts` — pure decision logic, unit tested (a service worker
  cannot be exercised in jsdom, so the decisions live outside the event handlers).
- `register.ts` / `update-notification.tsx` — registration (production builds only; the dev
  server has no `/sw.js`) and the update prompt.

**Two constraints you must not break:**

1. **`sw.js` must exist at the dist ROOT before the server boots.**
   `apps/server/src/integrations/static/static.module.ts` registers `@fastify/static` with
   `wildcard: false`, which enumerates `client/dist` **once** at registration and creates one
   route per file. A file that appears later falls through to the SPA catch-all, which answers
   `text/html` — and the browser rejects a worker script on MIME type. The Docker build already
   bakes `dist` before boot, so this holds; it breaks if you ever generate `sw.js` at runtime or
   serve `client/dist` from a volume populated after startup.
2. **No HTML is ever precached or used as a navigate fallback.** The same module rewrites
   `client/dist/index.html` at boot to inject `<script>window.CONFIG={…}</script>` (and stores
   the pristine copy as `index-template.html` **in the same directory**). A build-time HTML file
   therefore has no `COLLAB_URL`/`CLOUD`/upload limits and breaks the app. `isPrecachableFile`
   rejects every `.html`, and navigations are **NetworkFirst (3 s timeout)** falling back to a
   single runtime-cached copy of the last HTML the server actually served.
   The runtime asset/locale caches enforce the same rule from the other side
   (`isCacheableAsset`, issue #36): the SPA catch-all answers **200 `text/html`** for any
   unknown path, so in the deploy race — an old tab requests a hashed chunk the new deploy
   deleted — a status-only check stored the app shell in the CacheFirst `assets-v1` cache,
   where it stuck until logout. Anything HTML-shaped is refused there; `GET /api/files/*` is
   deliberately exempt, since no `/api` path reaches the catch-all and an uploaded `.html`
   attachment is legitimate HTML. Runtime cache writes also happen off the response path
   (`event.waitUntil`, issue #37): `cache.put` consumes the body, so awaiting it before
   returning delayed first byte by the full download.

**The API is classified before navigations** (`sw/routes.ts`). The app downloads attachments
with `window.open(downloadUrl)` — a *top-level navigation* to `/api/files/...`. Classified as a
navigation it went through NetworkFirst, so a file whose first byte outlasted the 3 s timeout
was answered with the **cached application shell instead of the file**, while fully online, and
the download simply produced an HTML page. No path under `/api/` is ever an SPA route, so
deciding on the path first removes the class; page navigations still reach the shell fallback
that offline boot depends on, and that ordering is pinned by tests.

Other invariants: non-GET requests and `Range` requests are never intercepted; `/collab` and
`/socket.io` are never routed (they are WebSocket upgrades, but the exclusion is explicit and
tested); everything under `/api` except `GET /api/files/*` passes through untouched; and the
worker never calls `skipWaiting()` on its own — a new build waits until the user accepts the
Mantine prompt, so an editor tab is never reloaded mid-session.

### Persisted REST cache (issue #18)

Phase 1b makes the shell *useful* offline by dehydrating the React Query cache into IndexedDB.
`main.tsx` swaps `QueryClientProvider` for `PersistQueryClientProvider` around the **same**
exported `queryClient` instance — a dozen modules import that binding directly, so it must be
wrapped, never replaced. Three new dependencies (`@tanstack/react-query-persist-client`,
`@tanstack/query-async-storage-persister`, `idb-keyval`), the first this feature has needed.

- **`persistence-policy.ts` holds the whole policy, and the query filter is an allowlist, never
  a denylist.** Only queries whose `queryKey[0]` is on the list reach disk. New query keys appear
  constantly in this app; a denylist would silently start persisting each one. `collab-token` is
  a live JWT and must never appear on the list — that is asserted by test, as is every other
  excluded family (search keys have unbounded key cardinality, `notifications` is registered
  `gcTime: 0`).
- **React Query's `onlineManager` must be driven by us, not by its own listener**
  (`online-state.ts` → `installQueryOnlineManager`). It initialises to `online = true` and by
  default only ever reacts to `online` / `offline` *events*, so a tab loaded while already offline
  never learns the truth: instead of pausing fetches it runs every restored query into a network
  error. That single default is what stands between a persisted cache and a usable offline app —
  without it the app renders "Error fetching page data." on top of a perfectly good cache, *and*
  the errored cache is then written over the good one. Both were observed in a browser. It was
  originally a one-shot seed from `navigator.onLine`; it is now a subscription to the reachability
  verdict, because on a VPN the events never fire at all (see **Detecting offline** below).
- **A snapshot is only written if it contains `currentUser`** (`isSnapshotWorthPersisting`).
  Persistence replaces the store wholesale and only successful queries are dehydrated, so a
  session that cannot reach the server would otherwise erase a good offline cache. Measured: one
  reload against an unreachable server left three page entries and no user.
- **Corrupt infinite-query data is refused on the way to disk *and* dropped on the way back**
  (`isCorruptInfiniteData` / `sanitizeRestoredClient`), because React Query validates only the
  *top-level* fetch result against `undefined` — for an infinite query that is the
  `{pages, pageParams}` wrapper, so a queryFn that resolves `undefined`/`null` for one page
  commits it silently and still reports success. A page is corrupt unless it is an object
  carrying an `items` array (an `IPagination`): a proxy's 200 **JSON** error body
  (`{"message":…}`) is object-shaped, passes the guarded `getNextPageParam`, and crash-loops in
  the component consumers (`flatMap((p) => p.items)`) exactly like the null case — so the
  predicate checks the pagination shape, not mere objectness. Observed in production: an office reverse proxy
  answered `POST /pages/recent` with 200 + HTML, the envelope unwrap (`req.data`) turned it into
  `undefined`, the persister froze it to `null` (JSON round trip), and every later boot crashed
  the home route in `getNextPageParam` ("can't access property 'meta', e is null" — blackscreen)
  before the post-restore invalidation could heal it. Private windows, with no persisted store,
  were immune — that asymmetry is the diagnostic tell. Three companion hardenings from the same
  incident, in decreasing order of load-bearing:
  - the **buster is now `APP_VERSION+APP_BUILD_ID`** (`features/offline/build/build-id.ts`:
    `BUILD_ID` build arg → git short SHA → build timestamp, so an arg-less Docker build still
    rotates), because the fork's package version is the base's on *every* build and a
    version-only buster never discarded anything. **Stated cost:** every deploy now discards the whole
    persisted query cache — one refetch cycle per device per deploy. Offline *edits* are
    untouched (draft journals, dirty registry and outbox are separate databases), but a device
    that is offline across a deploy boots without its read cache; acceptable against a
    poisoned store surviving forever, and the same trade `clearOfflineData()` already makes.
  - the **api client rejects 2xx HTML answers** on non-exempt `/api` endpoints
    (`lib/api-response-guard.ts`), turning a proxy interposition window into ordinary request
    errors instead of silently-absorbed `undefined`s. The rejection is a plain `Error` (no
    `error.response`), so callers reading `error.response?.data?.message` show their generic
    message and no re-auth is triggered — the app cannot distinguish which proxy answered.
  - the persisted infinite families' `getNextPageParam` is null-tolerant (`lastPage?.meta?...`)
    and `useCommentsQuery`'s own page aggregation skips null pages. **Scope, stated honestly:
    this is defence in depth for the query-observer math, not a render guarantee** — component
    render paths (`recent-changes.tsx`, `favorites-pages.tsx`, the tree) still dereference
    `page.items` and would crash on a poisoned entry that reached them; the sanitizer and the
    HTML rejection are what keep such an entry from existing. Pinned by
    `poisoned-cache-render.hook.test.tsx`, which mounts the real hooks over the real poison
    shape — the guards are one-character edits in upstream files, which is exactly what a
    "take theirs" rebase resolution reverts silently.
  Upstream-file delta of this fix, for the rebase tally: `page-query.ts` (3 guarded
  callbacks), `comment-query.ts` (guarded callback + null-skipping aggregation),
  `favorite-query.ts` (guarded callback), `api-client.ts` (HTML rejection), `vite.config.ts`
  (define + wiring), `Dockerfile` / `fork-image.yml` / `docker-compose.local.yml` (`BUILD_ID`
  arg). Non-persisted infinite queries (`pages-created-by-user`, `spaceMembers`, …) keep their
  upstream unguarded callbacks on purpose — they cannot be poisoned by a restore.
- **`UserProvider` renders whenever cached user data exists.** Previously it returned an empty
  fragment while `/users/me` was loading or errored, which is why phase 1a booted to a white
  screen. It now blanks only while the cache is still restoring or when there is no user data at
  all. Without this the persisted cache is invisible.
- **Restore invalidates active queries** (`onQueryCacheRestored`). The app's defaults are
  `refetchOnMount: false` + `staleTime: 5m`, which was harmless when a reload started from an
  empty cache and would otherwise pin a reloaded tab to yesterday's sidebar forever. The delay
  before invalidating is load-bearing: the callback fires before React has re-rendered, so no
  observer is active yet and `refetchType: "active"` would match nothing.
- **The two session exits are NOT the same call, and must not be re-unified.** `handleLogout`
  runs `clearOfflineData()`; the 401 handler's `redirectToLogin` runs
  `clearOfflineDataOnSessionExpiry()` (`session-expiry.ts`). ⚠️ **This is a deliberate narrowing
  of #18's stated behaviour.** #18 specified cleanup on both exits for *privacy on a shared
  machine*, when local page data held nothing but a cached copy of content the server already
  had. With offline editing it can hold the **only** copy of the user's work, so wiping it on a
  401 meant a token expiring after a long offline period, "log out all devices", an admin
  revoking a session, or a rotated `APP_SECRET` silently destroyed unsynced edits.
  An explicit logout is the user saying they are done with this device: it erases everything,
  unconditionally, every `page.*` database included. A 401 is *the session expired*, not *the
  user left*: it **never deletes upstream's per-user draft journals**
  (`page.<pageId>.user.<userId>`, matched by `isUserDraftDatabase`, kept via
  `keepUserDraftDatabases`), keeps the legacy `page.<pageId>` database of every page the dirty
  registry lists, the registry itself and a non-empty upload outbox, and erases everything else.
  Sign-in reconcile's erase keeps the journals too. **Consequence, stated plainly:** the kept
  journals are full local copies of every page that account opened (server-confirmed updates
  plus drafts), so a 401 is no longer byte-for-byte the logout path even with nothing pending,
  and after an account switch the previous account's journals stay on disk until that account
  logs out — upstream's own behaviour. What keeps them out of another account's session is the
  collab token's `sub` check online (`auth-query.tsx`, upstream) and the owner-id comparison in
  the offline edit gate; the ownership rules below are defence in depth.
  **The 401 cleanup must survive its own redirect.** `redirectToLogin` navigates at once, and
  `/login` used to restore the persisted cache — `currentUser` included — so upstream's
  `useRedirectIfAuthenticated` bounced straight back to the page: an endless ~2/s reload loop
  in which the cleanup never finished (seen in a browser on v0.98.1; v0.97 had the same shape).
  `beginSessionExpiry` therefore writes `docmost.offline.session-expiry-pending` synchronously
  before navigating; while it is set the persister restores nothing and the next boot resumes
  the cleanup (`resumeSessionExpiry`, which leaves cache persistence on). The marker is removed
  only when a run completes, or on a server-confirmed authenticated boot, and ownership
  reconcile waits for any run in flight. Pages with drafts in the owner's journals count as
  preserved work: the owner hint is kept and stamped, so the login page's own `/users/me` 401
  re-announces them instead of erasing the notice. To test this, rotate `APP_SECRET`: merely
  deleting `user_sessions` leaves the collab token valid, the editor pushes its drafts before
  the 401, and correctly nothing is announced.
  **The explicit logout's client-side exit is unstoppable** (`logout-exit.ts`): logging out
  while the server is unreachable used to reject on the transport error, run no cleanup and
  wedge the app. The server call is now best-effort; `clearOfflineData()` and the navigation to
  the login page always run. **The unavoidable residue:** an offline logout cannot invalidate the
  server-side session (the `authToken` cookie is httpOnly and the revoking `POST
  /api/auth/logout` never arrived), so it survives server-side until it expires.
  Upstream's `deleteLocalPageData()` (`lib/local-page-data.ts`) still runs first in
  `handleLogout` and is **not redundant**: besides the `page.*` databases it is the only thing
  that clears upstream's `unsaved-page-update:*` localStorage draft backups. Without
  `indexedDB.databases()` it deletes no database, which is why `clearOfflineData()`'s fallback
  derives both `page.<id>` and `page.<id>.user.<uid>` names from the query cache. Its other
  caller, the OAuth consent page's "switch account" (`ee/oauth/pages/oauth-consent.tsx`), is
  unreachable on the fork (EE-only endpoint).
- **Preserved data must be provably owned, and the readers enforce it themselves**
  (`data-ownership.ts`). An earlier 401 fix preserved first and settled ownership later, from a
  localStorage note one cleanup hook consulted, and an audit reached the *next user's session*
  through it three ways (an unrecorded owner read as "same user"; the hook gated on the switch;
  the hook consuming its notice on first sign-in). Four rules now hold, deliberately redundant:
  0. **Every authenticated boot stamps the disk** (`use-offline-resync.ts`), strictly *after*
     reconcile has decided — stamping first would relabel data reconcile was about to identify
     as somebody else's. Reconcile does not read a missing stamp as "yours": **unstamped *with
     records present* erases** (dirty registry or outbox). A fresh browser has no records and
     never pays for it. The localStorage hint is re-written at the same time, because reconcile's
     erase path drops it.
  1. **Nothing is preserved without a provable owner.** No owner hint, or the IndexedDB stamp
     cannot be written ⇒ the 401 takes the erase path (journals still kept, as above).
  2. **The owner lives beside the data**, under a reserved key *in the dirty-page store*.
     localStorage carries only a hint, because the axios 401 handler has no async boundary to
     read IndexedDB on; it is never what a reader trusts.
  3. **Reconciliation is triggered by the presence of the data**, never by a notice, and runs
     **unconditionally on sign-in** — `useOfflineDataOwnership()` takes no `enabled` argument.
     Mismatch *or* unreadable ⇒ erase.
  4. **The readers refuse on their own account.** `offlineDataIsOurs()` starts false; the edit
     gate (via `useOfflineDataOwnerId`) and the resync manager both require it.
  The login-page notice (`unsynced-recovery-notice.tsx`) names the registry's pages (blocked and
  legacy entries) and the queued-uploads count. With the switch on, pages with readable drafts in
  the owner's `page.<id>.user.<uid>` journals are merged in (unreadable journals are not
  counted). The fork's own notice is written right after the cleanup; the journal pages are added
  by a later compare-and-set rewrite, so a slow listing never delays it or revives a notice
  dropped meanwhile. Journal pages carry no title and show as "Untitled". With nothing to name the
  notice is not shown. An explicit logout drops it (`clearOfflineData()`), and a logout whose own
  server call answers 401 no longer runs the expiry path behind it
  (`isExplicitLogoutInProgress` in `logout-exit.ts`). The notice is an announcement only —
  **never a trigger for anything**. An **unreadable registry preserves everything** rather than
  reading as "nothing is pending".
- **`clearOfflineData()` itself** stops persistence *first* so a throttled write cannot restore
  what it erases, then drops the dehydrated cache, the `page.*` databases (all of them on logout),
  the retired `docmost-offline-sync` marker database, the dirty registry, the outbox and the SW
  runtime caches. Two deliberate omissions: it **keeps the build's precache** (compiled assets
  only; an activated worker never re-runs `install`, so deleting it would break offline boot
  until the next deploy); and it **does not `deleteDatabase` its own store**, only clears its
  records — idb-keyval holds the connection open with no `versionchange` handler, so the delete
  parks as `blocked` and then blocks every later `indexedDB.open` of that name.

### Offline editing (issue #19) — ⚠️ the fork's exception to "don't touch collab code"

Phase 2 makes a previously-synced page **editable with no connection**. Since v0.98 upstream does
most of the work itself: `PageDraftCache` (`features/editor/hooks/page-draft-cache.ts`, opened by
`hooks/use-page-ydoc.ts`) replaced y-indexeddb with a per-user IndexedDB journal,
`page.<pageId>.user.<userId>`, whose store `updates` holds server-confirmed updates and store
`custom` holds unacknowledged drafts keyed `["draft", ownerGuid, seq]`. Each draft owner is
guarded by a Web Lock, `hasCachedDocument` reports whether a confirmed document was restored, the
drafts are replayed when a writable connection authenticates, and a refusal is rolled back with
`discardRejectedChanges()`. Once the collaboration room is mounted, upstream already edits
offline. What upstream does not do is **mount the room without a collab token** — `collab-token`
is a live JWT and never persisted, so an offline boot stays on the static copy — and that is
what the fork adds.

**The standing cost, stated plainly.** `apps/client/src/features/editor/page-editor.tsx` is
upstream's collaboration editor, and upstream reshapes it. **When it changes shape this patch must
be re-implemented by hand against the new file** — do not resolve it as a merge conflict and
hope. `git diff v0.98.1 -- apps/client/src/features/editor/page-editor.tsx` is +26 −7, of which
the vim wiring (imports, an effect and `VimStatusIndicator`) is +20; the offline part is:

1. one import line from `features/offline/offline-editing.ts` (a barrel that exists purely so
   this is *one* import to re-create), replacing upstream's `jwtDecode` import;
2. `usePageYdoc(...)` wrapped in `useRefusedEditsNotice(..., pageId)` (see **Refused edits**);
3. `const mountOffline = useMountCollabRoomOffline(pageId, localDoc?.hasCachedDocument,
   user?.id)` and `(hasCollabToken || mountOffline)` in `canMountEditor`;
4. `isCollabTokenExpired(collabQuery?.token)` in `handleAuthenticationFailed` instead of
   `jwtDecode`, which **throws** on the undefined token an offline boot produces;
5. `token={collabQuery?.token}` on the `HocuspocusRoom`.

`page-editor.offline-mount.test.tsx` renders the real `PageEditor` and fails if the mount or the
refused-edits wiring is dropped — which is what a "take theirs" rebase resolution does silently.

**The gate** (`offline-edit-gate.ts`, `canEditWithoutConnection` pure and table-tested) lets the
room mount tokenless only when all hold: the switch is on; `hasCachedDocument` is true (a page this
browser never synced for this user has no confirmed document and is never editable); the offline
data is settled as ours **and its owner id (`useOfflineDataOwnerId`) equals the editor's user
id** — the editor takes its user from `useCurrentUser()`, which can be a restored previous
account, and with no token there is no `sub` check; and the server is unreachable
(`reachability.ts`). The verdict is latched per page (`PageEditor` is keyed by page), and the
latch never outlives a change of user. With no token the shared socket is never acquired; when
the token arrives the room swaps in an authenticated provider and upstream's sync and draft
replay take over. `hasCachedDocument` replaced the fork's own sync markers and content check
(`sync-markers.ts`, `doc-content.ts`, deleted); the fork's dropped-write warning
(`unsynced-changes.ts`) and dirty tracking (`dirty-tracking.ts`) are deleted too, because
upstream now handles `SyncStatus(0)` itself.

**A tokenless provider must not close its successor** (`patches/@hocuspocus__provider@4.9.0.patch`,
ported from 4.5.0 and still needed on 4.9.0 — rebase or drop it on upgrade). Destroying the
tokenless provider calls `detach()`, whose `CloseMessage` is addressed only by document name; on
the never-opened shared socket it was queued, flushed after the authenticated provider's Auth,
and the server closed *that* provider's document connection. The patch sends the Close only
while the WebSocket is open. Pinned by `tokenless-provider-close.test.ts` (real provider classes,
fake WebSocket) and `tokenless-room.test.ts`.

**Refused edits** (`refused-edits.tsx`). The server marks a connection read-only for space
READERs, page-level restrictions, **the fork's page lock** and trashed pages, and answers a write
with `SyncStatus(0)`. Upstream rolls refused edits back (`discardRejectedChanges`) on three
paths — `SyncStatus(0)`, an access change to `none`, and an authentication failure with 403/404
— **without telling the user**. Decision: keep upstream's rollback; the fork wraps
`discardRejectedChanges` so that, when pending edits are discarded, a persistent red
notification ("Changes not accepted") offers **"Download my version"**: the document as it
stood just before the rollback, as Markdown (lossy for diagrams, embeds and other rich nodes).
Not gated on the switch. This replaces the old "nothing may ever discard it" guarantee for edits
made in the open session; drafts inherited from other tabs or sessions are kept by upstream as
`WAIT_FOR_WRITE` and replayed later. (On the `SyncStatus(0)` path upstream also stores a
`refused-copy` record in the journal; no UI reads it.) The wrapper also registers the open editor's cache for
background sync (`registerOpenPageDrafts`, see #20).

**The lock reaches collaboration only through `canUserEditPage`**, which reports a locked page as
a restriction the user may read but not edit, turned into `readOnly` by the server's access
check. Known gap, not applied: `CollabAccessService.recheckAccess` demotes *live* connections on
permission changes, but `POST /pages/lock` does not call it, so a lock reaches an
already-connected writer only on reconnect; the fix is one `recheckAccess({ pageIds })` call in
the handler. Test gap: `authentication.extension.page-lock.spec.ts` mocks `canUserEditPage`, and
the `is_locked` → synthetic-restriction mapping in `page-permission.repo.ts` has no direct test.

- **The switch is `localStorage`, default off** (`offline-editing-settings.ts`, key
  `docmost.offline-editing`): a setting that gates *offline* behaviour has to be readable on the
  boot where there is no network. With it off the room never mounts tokenless, no offline banner
  renders, no background sync loop exists and the title editor behaves as upstream. A page must
  be opened online (as this user) before it can be edited offline. **The switch does not make
  the app identical to upstream**: the service worker, the persisted query cache, the
  connectivity pill, the cross-account ownership check (which creates the empty
  `docmost-offline-dirty` database on every authenticated boot) and the refused-edits notice
  all apply switch or no switch.
- **Banners** (`offline-editing-banner.tsx`, rendered from `full-editor.tsx`): only the grey
  "Offline — changes are saved locally…" banner is live. The red "no longer available" and
  orange "could not be saved" branches remain in the component, but nothing calls
  `reportPageUnavailable` or `setUnsyncedChangesWarning` any more (`offline-edit-state.ts`);
  refusals surface through the refused-edits notification instead.
- **The page title stays offline-disabled** (tooltip: "Title editing requires a connection").
  It is not in the Yjs document — `title-editor.tsx` saves it through a debounced
  `POST /api/pages/update` with no queue or retry, so offline it fails with "Failed to save page
  title". A title outbox is out of scope.

Known limitations:
- After a **long** outage, if the shared socket is already open when the token arrives, a stale
  Close from the tokenless provider can still reach the authenticated provider: a ~30 s stall
  until the socket's no-message timeout recycles it, self-recovering, nothing lost (edits are in
  the journal). Upstream has the same shape on token refresh. Deferred by decision.
- The cross-account guard cannot help on a boot that is **offline from the start**: without the
  server the client cannot tell accounts apart, so the cached user is the settled owner.

### Background sync on reconnect (issue #20)

Phase 3 pushes offline edits on reconnect **without the user re-opening anything**. It lives in
`features/offline/`, hosted by `OfflineIndicator` (which `layout.tsx` already mounts), and adds no
lines to `page-editor.tsx` beyond #19's. It does drive upstream's `PageDraftCache` from outside
the editor, which is why it counts as collaboration-adjacent.

- **Which pages to push is read from upstream's journals** (`draft-journals.ts`,
  `listPagesWithDrafts`): every `page.<id>.user.<uid>` database of the *verified* user whose
  `custom` store holds a draft key. Opens are read-only. Without `indexedDB.databases()` (Firefox
  before 126) it probes `page.<id>.user.<uid>` for the page ids in the query cache. The probe
  never creates a database (`openExisting(…, false)`); some engines may keep an empty version-0
  entry behind, which upstream's open upgrades normally (unverified in real browsers). Boot,
  `online` and manual passes scan every journal; periodic passes use the registry plus the last
  scan. ⚠️ `draft-journals.ts` mirrors upstream's journal layout (store names, draft keys, the
  `unsaved-page-update:*` localStorage backups) and **must be re-checked whenever
  `page-draft-cache.ts` changes**.
- **The push goes through a real `PageDraftCache`** on a **private socket**, wired exactly like
  the editor's room (`resync-session.ts`: cache → `PageCollabSocket` → provider, `bindRoom`, the
  `authenticated` / `disconnected` / `incoming` events), so drafts are removed only when the
  server acknowledges them. Private because the editor's shared socket is refcounted by mounted
  editors and v4's `attach()` throws when a socket already carries an authenticated provider for
  the same document. Nothing is published on a read-only scope, and no awareness is sent.
- **Verdicts** (`resync-page.ts`): `synced` (handshake seen, session settled, nothing pending and
  the journal empty); `blocked` — the server said so: read-only scope, `SyncStatus(0)`, or an
  authentication failure with a token `isCollabTokenExpired()` says is valid; never discards, and
  on `SyncStatus(0)` the session also calls `cache.disconnected()` so no later ack can confirm
  the refused packet; `retry` (no token, no handshake, connection lost, no ack, session or
  storage failure); `held` (the remaining drafts belong to a live tab, which holds them through
  `PageDraftCache`'s per-owner Web Locks and pushes them itself); `aborted`.
- **Three exclusions.** Serial within a tab; one tab per browser via
  `navigator.locks.request(…, { ifAvailable: true })`; and never the page on screen
  (`open-page-registry.ts`, checked before each page and on every poll). A page opened mid-push
  aborts the session, and the open editor's cache is then asked to adopt the drafts the session
  held (`resumeOpenPageDrafts`, registered by `registerOpenPageDrafts` from the refused-edits
  wrapper), since `PageDraftCache` adopts another owner's drafts only on authentication.
- **The collab token** comes from `fetchCollabToken(userId)`, which accepts only a token whose
  `sub` is that user (cached or fresh) and stores a fresh one under `["collab-token",
  workspaceId, userId]`, the key `useCollabToken` uses.
- **A pass stops between pages** if the manager stopped, the switch turned off, ownership is no
  longer ours or the settled user changed; and it requires the owner stamp in the registry to
  match the current user before reading any journal.
- **The dirty-pages registry** (`dirty-pages.ts`) now holds only what the journals cannot:
  **blocked marks** (with reason and a link built from metadata captured at record time, so the
  blocked list survives query-cache eviction; `journal: true` entries are pruned once the journal
  holds no drafts), the owner stamp, and **legacy v0.97 entries**. A legacy entry is migrated by
  reading the old `page.<id>` y-indexeddb database (never created: a creating open is aborted and
  the database deleted) and applying it to the session's `PageDraftCache` as a local edit, which
  is then pushed like any draft. It is cleared only once the legacy document is confirmed missing
  or empty, or pushed.
- **Blocked entries are never discarded**, and the UI is a persistent affordance in the
  indicator's review modal rather than a toast.
- **The switch gates everything.** With it off the manager is never created — no timers, no
  `online` listener — and the switch is reactive.

Deviations from #20, deliberate: the retry schedule is `5 s → 15 s → 60 s → 3 min → 10 min`, and
blocked entries are retried on *trigger* passes (boot, online, manual) but skipped by the periodic
timer, which would otherwise burn a 30 s timeout per locked page on every tick.

Known limitations:
- Legacy edits can merge late into pages that moved on since; a user who already retyped them
  gets duplicates.
- Re-running a legacy migration while a live tab holds the first migration's draft can store a
  duplicate draft record (storage only).
- Another tab's editor that authenticated while a session held the draft locks adopts those
  drafts only on its next authentication.
- The push skips upstream's client-side page-verification gate (`usePageEditMode`). Harmless
  while `PAGE_VERIFICATION` is not enabled; if it ever is, a background push would silently
  invalidate verified pages.
- A page whose lock is lifted while the tab sits idle is not re-attempted until the next
  trigger pass; titles are REST-only and not pushed.

### Attachment upload outbox (issue #21) — Excalidraw & media offline

Phase 4, **opt-in behind the same `docmost.offline-editing` switch**. Attachments never touch the
CRDT: an Excalidraw drawing is one SVG published over REST, a pasted image is a REST upload the
node then references. So offline attachment work is an *outbox*: `upload-outbox.ts`, its own
IndexedDB database (`docmost-offline-outbox`), holding the blob plus enough to replay the upload
and repair the document afterwards, keyed by **the attachment id the document points at**.

⚠️ **The Excalidraw conflict caveat.** v0.98 never overwrites an attachment: every save publishes
a new diagram version (see **Diagram attachments**), and an offline save replays as one too. What
remains is a **silent conflict** when a collaborator publishes the same diagram meanwhile: Yjs
keeps one set of node attrs, so the block shows one of the two versions and the other survives
only in the diagram's history; if the collaborator's change removed or re-pointed the block, the
replay's node-gone verdict is only logged. No merge, no prompt.

**Call sites, one import each** (`offline-uploads.ts` is the barrel, like `offline-editing.ts`):

- `use-diagram-draft.tsx` (upstream): `publishDiagramOrQueue` instead of `uploadFile` in
  `publish`, `publishedDiagramSrc(attachment)` instead of the hand-built `src`,
  `useHoldDiagramRewrites(session.previousAttachmentId)`, and `autosave` also returns early when
  `diagramDraftsUnreachable(type)`.
- `use-diagram-editor.ts` (upstream): the server draft read on open is skipped when
  `diagramDraftsUnreachable(type)`.
- `editor-paste-handler.tsx` (upstream): `handlePaste` / `handleFileDrop` call
  `queueMediaFilesOffline` at the top of their file branches, **only for page upload targets**
  (templates have no offline path). It answers `false` — do the upstream thing — in every
  non-queueing session; otherwise it enqueues each file and inserts a pending node. The attr
  shapes live in one module (`pending-media.ts`), transcribed from the upstream upload pipeline.

**`publishDiagramOrQueue`** is upstream's `uploadFile` for everything but an Excalidraw publish to
a page. `diagramDraftsUnreachable` is true for Excalidraw while saves are queued: upstream's
server-side draft read and autosave would only fail. With the switch on and the server
unreachable — or on a *transport* failure in an apparently-online session, since the reachability
verdict lags the first dropped request — the SVG is queued; a server *answer* is always rethrown.

- **Which key.** The record is keyed by the block's own attachment id, so the node keeps it and
  collaborators keep seeing that version until the replay re-points it. A **placeholder** id is
  used instead for a new diagram, a block whose id other nodes on the same page share (copies keep
  one id) or that cannot be counted (`countNodesOnOpenPage`), and a node whose record belongs to
  another page (the block was copied): only the edited block is re-pointed.
- **The `?t=` src.** The queued result keeps the id, so `publishedDiagramSrc` adds a fresh `?t=`
  to make the node view reload the image through the service worker, which matches outbox records
  by id, never by query string. A published version gets upstream's plain URL.
- **The predecessor** (`publishedPredecessor`) is the record's uploaded version, else the version
  it was saved from, else — for a leftover v0.97 `overwrite` record — its key. It is never a
  placeholder; a placeholder whose record is gone publishes as a new diagram. This lookup also
  runs with the switch off for a placeholder id.
- **A stable `publishId`** comes from the modal session and is stored on the record; a legacy
  record gets one persisted before its first upload (`ensurePublishId`). The server dedupes on it
  (scoped to author, page, type and predecessor), so a retry after a lost response returns the
  version already landed.
- **An unsent blob is never overwritten.** A re-save over a `pending` record first moves the old
  blob to a fresh key as a **replay-only** copy (`preserveAsReplayOnly`), queued before the new
  save; it lands as a history version and is deleted. A save that arrives while the previous blob
  is uploading stays pending and continues from the version that just landed
  (`markUploadUploaded`).

**The pending-URL trick.** A queued upload's node carries `src = /api/files/<id>/<fileName>`, a
*real-shaped* attachment URL. The service worker's `api-file` route consults the outbox **before
the network** (`sw/outbox-serving.ts`) and answers from the queued blob (`x-docmost-sw-outbox:
1`), so a pending node renders offline, after reload and online before the replay lands, with no
change to any upstream node view — and reopening a queued diagram loads the queued drawing, not
the server's. Version URLs are immutable, so nothing in the SW files cache needs purging. Cost:
with no service worker (dev server) a pending node is a broken image until replay.

**Replay rides the #20 manager** (`upload-replay.ts`, after the page loop): same lock, triggers,
backoff and ownership gates, and the same blocked-on-trigger / skip-on-periodic rule. No
open-page exclusion — an upload is REST and touches no provider. 403/404 → `no-access`, other 4xx
→ `rejected` (both kept and listed in the review modal **with a Download affordance**, because
the blob is the only copy); transport/5xx → retry; 401 → retry (the session-expiry path
preserves the outbox). Each record is re-read at upload time. The queue is published on an
offline boot too, so a reload while offline still shows "N uploads waiting for connection".

**Rewrites are deferred, never done in an ephemeral provider.** After an upload the node is
re-pointed through the page's **live editor** (`pageEditorAtom`, published upstream); otherwise
the record stays `uploaded` (the worker keeps rendering it) and `pending-node-rewrite.ts` settles
it on a later pass or page open in this tab. Leftover v0.97 records are rewritten like the rest.
Rewrites wait until the offline data is proven ours (records are keyed by real ids, so a previous
user's record could re-point this user's node) and while that diagram's modal is open in this tab
(`holdDiagramSession`: upstream's Save & Exit refuses once the node's id moved). **Node-gone**
deletes the only renderer of the URL, so it is believed only in an editable editor for that page,
past its initial-empty state, with no unconfirmed journal drafts or legacy registry entry for the
page, and it is logged. A settle deletes the record only if it is still the same upload
(`deleteSettledUpload`), so a newer save from another tab survives. Until the rewrite **other
clients see a placeholder URL as a broken attachment**, for a new offline diagram as for media.

**Session expiry preserves the outbox** under the provable-ownership rules of #18, and reconcile's
unstamped branch consults it as well as the registry.

**Excalidraw fonts are self-hosted** (`build/excalidraw-assets-plugin.ts` +
`excalidraw-assets.ts`): the build copies the package's fonts into `dist/excalidraw/**` and
`register.ts` sets `window.EXCALIDRAW_ASSET_PATH`. Latin families are `optional` precache entries;
the large Xiaolai CJK family stays out of the manifest and is runtime-CacheFirst via the
`/excalidraw/` route.

**Durable storage** (`durable-storage.ts`): `navigator.storage.persist()` is requested when the
switch is turned on and on every boot with it on — **never with it off**, because Firefox answers
with a permission prompt. Advisory only; it protects against eviction under storage pressure, not
against clearing site data.

Known limitations. Media: a queued **video** does not preview while pending (browsers fetch
`<video>` with `Range`, which the worker never intercepts); an `uploaded` record whose page is
never reopened in this tab keeps its blob until logout; no per-node "pending" badge; and cutting a
pending node and pasting it on another page leaves the record's `pageId` on the original page, so
reopening that page reads "node gone" and deletes the record. Excalidraw (**not browser-verified
yet**):
- after an offline publish the server still holds stale drafts, and upstream's `discardCheckpoint`
  fails with a toast; on reconnect autosave can answer 409 "Autosave paused";
- when the publish fails, upstream's error path tries `saveDraft`, whose own failure can mask the
  real error;
- the rewrite hold is per tab;
- a transport reroute followed by a re-save can produce one duplicate version;
- a direct online save leaves an existing pending record in place, which later lands as an extra
  history version;
- a blocked record that is re-saved keeps a blocked replay-only copy, still offered for Download;
- placeholders are recognised as uuid4 (`isPlaceholderAttachmentId`); real attachment ids are
  uuid4 only on pre-v0.2 databases.

**Upload outbox repro** (switch on, page previously synced):

1. Offline, open an existing Excalidraw diagram, draw, **Save & Exit**: the modal closes, a blue
   "saved on this device" notification appears and the preview shows the new drawing. Reopen it
   offline: it loads the new drawing. Save again, and draw a new diagram too.
2. Offline, paste an image and drag-drop a PDF: both render immediately and survive a reload
   while still offline; Network shows `/api/files/<uuid>/...` answered with
   `x-docmost-sw-outbox: 1`. Reload: the "N uploads waiting for connection" pill reappears.
3. Reconnect: `[docmost] offline uploads: … queued upload(s) to push` in the console, and the
   nodes now point at real attachment ids. The existing diagram's history gains **one version per
   offline save**, and the new diagram gets its own attachment.
4. Lock the page (or permanently delete it) from another account before reconnecting: the review
   modal lists the files with a working **Download**, and nothing is discarded.
5. Log out while offline with a queued upload: the app reaches the login page and every offline
   store is erased.
6. Switch off ⇒ an offline Excalidraw save fails with the modal left open and paste does nothing,
   exactly as upstream.

### Detecting offline (`reachability.ts`) — ⚠️ `navigator.onLine` is not it

Everything above depends on one question, and for phases 1b–3 that question was answered by
`navigator.onLine`. **It is not a reachability signal**, and on a real deployment it broke the
feature outright: with a VPN configured, both Chrome and Safari keep reporting
`navigator.onLine === true` after Wi-Fi is switched off, because the tunnel's virtual interface
(`utun*` on macOS) is still up. The spec only makes `false` meaningful — `true` means an interface
exists. Captive portals, an Ethernet cable into a dead switch and bridged VM adapters all do the
same thing.

Every consumer was wrong at once, and one of them silently: the #19 gate never opened, so offline
editing did nothing; React Query was never paused, so restored queries errored on top of a good
cache; and because the property never *transitions*, **neither `online` nor `offline` ever fires**
— so the #20 reconnect trigger did not exist either and pending edits waited for the ten-minute
periodic timer.

- **The question is "can we reach *this* server", never "is there internet".** For a self-hosted
  install a third-party probe is wrong in both directions — a server reachable only across the VPN
  is up with no internet at all, and a working connection says nothing when the container is down
  — besides sending a request somewhere the operator did not choose.
- **The probe is `GET /api/health/live`, and every property that makes it the right target is a
  property of this deployment**, verified in the tree rather than assumed: it returns `ok` without
  touching Postgres or Redis, `HealthController` carries no `JwtAuthGuard` (guards are
  per-controller; there is no global one), it is excluded from `DomainMiddleware`, from the
  `workspaceId` preHandler and from request logging, and only `auth.controller.ts` is rate limited.
  **Zero server changes**, which is what keeps the offline feature's promise about `apps/server/`.
- **The probe carries credentials (`same-origin`), and must keep doing so.** The endpoint needs no
  session, so omitting the cookie looks like hygiene — but behind an authenticating reverse proxy
  (Cloudflare Access, oauth2-proxy, Authelia) a cookie-less request is redirected to the identity
  provider, `fetch` follows it cross-origin, and the request rejects on CORS. Every probe would
  fail forever on a perfectly healthy deployment, and the verdict pauses React Query. There is
  nothing to protect by omitting: this is our own origin, and every other request the app makes
  sends the same cookie. Asserted by test.
- **The service worker must never be allowed to answer it.** `sw/routes.ts` passes through every
  `/api/` path except `/api/files/`, and a test asserts the classification *from the probe
  constant*. `cache: "no-store"` governs the HTTP cache and says nothing about Cache Storage, so a
  probe the worker could serve would report a server unreachable for a week as up.
- **Any HTTP response counts as reachable, including 404 and 502.** The question is whether packets
  completed a round trip, not whether the server is well: a reverse proxy that does not forward
  this one path must not be able to convince the app it is offline. Only a transport failure or a
  timeout is a failure — which also handles captive portals, whose cross-origin redirect makes
  `fetch` reject on CORS.
- **Hysteresis one way only.** Two consecutive failures declare unreachable (a single dropped
  request is ordinary, and the verdict *pauses every query in the app*); a single answer from the
  server declares reachable immediately. That asymmetry is what makes a wrong offline verdict
  self-correcting, and it matters because `installQueryOnlineManager` hands this verdict to React
  Query.
- **The probe is the fallback, not the signal.** `lib/api-client.ts` reports every axios response
  as reached and every transport-level failure as suspect, and `collab-connection-watch.ts` does
  the same for the collaboration socket — a completed handshake is proof, a drop is only a hint,
  and it must persist 3 s to count at all because the status leaves `Connected` in ordinary use
  (the editor marks a handshake still pending after 7.5 s `Disconnected`). An
  app in use therefore probes approximately never; the 30 s heartbeat exists solely for an **idle**
  tab, which makes no HTTP requests at all and would otherwise not notice a dead network until the
  user's next click. It is skipped while the tab is hidden and while traffic is flowing.
- **`whenServerReachable()` resolves only on a *definitive* verdict**, and `use-offline-resync.ts`
  awaits it before deciding whether to trust the cached user. Reading the optimistic boot
  assumption instead is what left offline editing dead on a cold offline boot: `getMyInfo()` failed,
  ownership refused to settle, and the gate requires `offlineDataIsOurs`.
- **Subscribers are notified by comparing against the last *published* verdict**, not by a
  before/after comparison inside the update. `navigator.onLine === false` is a live veto on every
  read, so when Wi-Fi really is switched off the verdict changes *before* the `offline` event
  arrives — a before/after comparison sees `false → false`, concludes nothing changed, and tells
  nobody. Caught by a test, not by a browser.

Consequences worth knowing: a session whose **server** is down (rather than whose network is) now
opens the #19 gate too, which is the same situation from the document's point of view and pushes on
recovery like any other offline edit. A session that can reach the API but not the collaboration
WebSocket still stays read-only. And an idle tab now sends one ~200-byte unauthenticated,
unlogged request every 30 s — deliberately unconditional, like phases 1a/1b, because the verdict
drives the offline pill and React Query's pausing as well as the editing gate.

Known limitation (measured on v0.97.0): after a **long** outage (~35 s) a live edit typed in the
first seconds after the server returns can take up to ~30 s to reach it. The tokenless editor
provider cannot authenticate; the authenticated one exists only once the `collab-token` query
resumes, which is paused until the verdict flips, and the idle probe has backed off meanwhile.
Nothing is lost (the edits are in the draft journal). See also the stale-Close stall under
**Offline editing**.

**The one deployment shape to keep in mind**, stated rather than hidden: a reverse proxy that
forwards `/api/*` but **black-holes** `/api/health/live` specifically — no response at all, not
merely a 404 — makes an *idle* tab decide it is offline. React Query then pauses fetches, so the
recovery signal cannot come from a query. Two things stop that being terminal, and neither is the
probe: the collaboration socket is not routed through React Query, so opening any page produces a
handshake that reports reachable and unpauses everything; and the first successful response of any
kind does the same. It is worth verifying with the `curl` in the repro above rather than relying on
those, because "idle tab shows the offline pill" is a confusing thing to debug.

## Vim keybindings (`features/editor/extensions/vim-mode.ts`, PR #26)

Modal editing in the **page editor only**, off by default behind the `vimMode` user preference
(same plumbing as `editorToolbar`, straight through `updatePreference` into the existing settings
JSONB — no migration). Nothing here touches the collaboration/persistence path.

**Status: spike.** [`vim-prosemirror@0.2.0`](https://www.npmjs.com/package/vim-prosemirror) is
three weeks old, single-maintainer, and already patched twice. It is on trial, not adopted.

**We wrap its raw ProseMirror plugin, never its Tiptap extension** (`vim-prosemirror/tiptap`):

1. Its wrapper calls `editor.commands.undo()` unguarded, which throws in the pre-sync static
   editor, the readonly editor and the history editor — all of which share `mainExtensions` and
   load no history extension.
2. Its `>>`/`<<` hardcodes `sinkListItem("listItem")` and never reaches our `Indent` extension or
   task items.
3. The preference must toggle **without rebuilding the extension array**, which would recreate the
   collaborative editor mid-page. So the plugin is always registered and gated per-editor at
   runtime through a `WeakMap<Editor, VimRuntime>`, and `mainExtensions`' other consumers
   (readonly, history, transclusion, template) can never pick it up.

**Command lookup must stay lazy.** `addProseMirrorPlugins` runs while the `Editor` is still being
constructed — `createCommandManager()` has not run yet — so a captured `editor.commands` is an
empty map and every lookup misses silently. That is what broke `u`. Resolve per keypress.

**Keys we take back from vim** (`shouldBypassVim`): the library reads `event.ctrlKey` and never
looks at `metaKey`, so on macOS every Cmd chord arrives as a bare vim key — Cmd-V entered visual
mode, Cmd-C started a change operator, Cmd-X deleted a character. Cmd and Alt chords are now
handed back whole; on non-Apple platforms, where Ctrl is both modifiers, the browser and app keep
`a c v x z y f` and vim keeps the rest of its Ctrl bindings. Open slash/emoji popups bypass too.

**Touch devices are opted out.** Soft keyboards emit `keydown` with keyCode 229 and no usable
`key`, so modal editing silently degrades to always-insert.

### The two dependency patches (`patches/vim-prosemirror@0.2.0.patch`)

`VimState.register` is declared in the types but is **dead code** in 0.2.0 — there is no register.
`y`/`d`/`c`/`x` write to the *system clipboard* and `p` reads it back with
`navigator.clipboard.read()`, which is permission-gated in Chrome and Safari (a Paste dialog on
every press) and absent for page script in Firefox. It is also async and unawaited on the write
side, so `dd` then a fast `p` can race, and its own Markdown re-parser competes with our
`MarkdownClipboard` extension.

1. `p`/`P` paste the in-memory register synchronously, like vim's unnamed register. Pasting from
   *outside* the editor stays on Ctrl/Cmd-V — the only path that reaches Docmost's own paste
   pipeline (image/file upload, markdown transform), which vim's path cannot do.
2. The register is recorded **before** the `navigator.clipboard` guard, not after. Upstream's
   early return meant `y`/`d`/`c`/`x` recorded nothing in a non-secure context, so `p` was dead on
   plain-HTTP self-hosted deployments.

If a third patch becomes necessary, vendor the package into `packages/editor-ext` instead — at
that point our own vim code outweighs the glue.

### Known gaps

- No `:` ex commands, so no `:%s/pat/rep/g` — tracked in issue #25. `Mod-F` find & replace is
  unaffected and still works.
- `Escape` is consumed in normal mode, so it will not close the find dialog from inside the editor.
- `zz`/`H`/`M`/`L` resolve against the scroll container and are untested against our layout.
- `vim-prosemirror` publishes ESM with extensionless relative imports, which Node's resolver
  rejects. Vite backfills the extension; **vitest needs `server.deps.inline`** (see
  `apps/client/vitest.config.ts`).

## Personal spaces (`core/personal-space`)

Lets a workspace MEMBER own exactly one space of their own. The **only** thing this adds is a
second way to create a space; everything after creation is an ordinary space.

**Almost all of it already shipped natively in the upstream base (since `v0.95.0`)** — the schema
(`spaces.is_personal` + the `spaces_personal_creator_unique` partial index),
`SpaceRepo.findPersonalSpace`, `SpaceService.createSpace`'s `{ isPersonal }` option, the audit
entry, the workspace toggle (`settings.spaces.allowPersonal`, licence-gated on
`Feature.PERSONAL_SPACES` in `workspace.service.ts`) and the **entire client**
(`apps/client/src/ee/personal-space/*`; the client `ee/` dir is in-repo, only `apps/server/src/ee`
is the unfetchable submodule). Only the two endpoints the client calls — `POST
/personal-space/info` and `POST /personal-space/create` — were EE-only. This module is those two
endpoints and nothing else; there are **no client, schema or permission-model changes**.

**Why a separate endpoint at all.** `spaces/create` requires the workspace-level
`Manage`/`Space` ability, which MEMBERs do not have (`workspace-ability.factory.ts`), so a member
can otherwise never own a space. `personal-space/create` deliberately does not perform that check
— the admin toggle plus the one-per-creator unique index are what replace it. That is the whole
feature, and it is why the create path lives in its own controller rather than as a flag on
`spaces/create`.

**Licensing is checked once, on the toggle write**, matching the MCP module: an unlicensed
workspace can never switch `allowPersonal` on, so the endpoint checks only the toggle. `info` is
deliberately *not* toggle-gated — turning the toggle off stops new personal spaces, it does not
hide the one a user already owns (which is what the client's top menu expects).

**The slug is generated, never accepted from the client** (the modal has no slug field).
`slugBase()` folds accents, drops apostrophes and collapses the rest to hyphens, then up to four
retries append a short nanoid suffix — personal-space names collide by nature (two Sams in one
workspace). Its output is asserted against `CreateSpaceDto`'s slug regex by test, since nothing
else validates a server-generated slug.

**A trashed personal space blocks creating a new one.** v0.98 added space trash.
`findPersonalSpace` skips trashed spaces but the unique index covers only live ones, so a second
space created while the first sits in the trash made the first unrestorable ("This person already
has a personal space") until the trash cleanup purged it. `personal-space/create` therefore refuses
with "Your personal space is in the trash. Ask a workspace admin to restore it"
(`findTrashedPersonalSpace`). `info` still returns null for a trashed space — the client knows only
"has one" or "create one" — so the member sees "Create personal space" and gets that message.
Restoring needs the workspace-level Manage/Space ability, so only an admin can, from Spaces → Trash.
Workspaces that already have a second personal space from before this fix are not repaired.

### Deliberate non-changes (behaviour you should know about before enabling it)

These are all pre-existing Docmost semantics, kept as-is on purpose:

- **Workspace owners/admins cannot see a personal space.** `SpaceAbilityFactory` resolves roles
  purely from `space_members` and has no owner override; `WorkspaceCaslSubject.Space` is checked
  in exactly one place in the server (`space.controller.ts`, `spaces/create`). So an owner cannot
  read, list, export or delete another user's personal space, and cannot add themselves to it.
  This is already true of any space an admin isn't a member of — personal spaces just make that
  set large. Creation is still audited (`SPACE_CREATED` with `isPersonal: true`).
- **"Personal" is not enforced after creation.** The creator is space ADMIN, so they can rename
  it, add members/groups, or public-share pages from it (still subject to `disablePublicSharing`).
  Nothing re-reads `is_personal`.
- **Deleting a user orphans their personal space.** `workspace.service.deleteUser` removes the
  user's `space_members` rows but never touches `spaces`, so the space survives with zero members:
  unreachable by everyone and undeletable through any route. Pre-existing for any space, but
  personal spaces make it routine — fix it deliberately, not as a side effect of this feature.

## Native OIDC sign-in (`core/oidc`)

Sign-in through **one** OIDC provider (built for Keycloak brokering Microsoft), configured from the
environment: `OIDC_ISSUER_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, optional
`OIDC_REQUIRED_ROLE` (the ID token's `roles` claim must be an array containing it). **Off unless
all three of issuer, client id and secret are set**, and always off with `CLOUD=true` (the
callback is `${APP_URL}/api/oidc/callback`, which a multi-workspace host does not route).

**Not the personal-spaces pattern.** The EE endpoints (`/api/sso/oidc/:providerId/...`), the EE
settings UI and `auth_providers` rows are deliberately not used: the shipped SSO client is under
the Enterprise licence. With `auth_providers` empty, upstream's `SsoLogin` renders nothing; the
"Sign in with SSO" button is our own (`features/oidc/oidc-login-button.tsx`), shown when
`POST /workspace/public` reports `oidcEnabled`.

- **Routes** (public, `/api` prefix, workspace resolved by `DomainMiddleware`): `GET
  /api/oidc/login` (code flow + PKCE S256; state, nonce, verifier and a redirect go in an
  HMAC-signed httpOnly cookie, 10 min, path `/api/oidc`), `GET /api/oidc/callback`, `GET
  /api/oidc/logout`. Login and callback have their own throttler, `OIDC_THROTTLER` (60/min per IP,
  not `/auth/login`'s 10, since an office behind one address signs in at once). Every failure lands
  on `/login?oidc_error=1`; the reason is only in the server log. `redactSensitiveUrl` strips the
  callback's query from request logs.
- **The post-login redirect** is checked on the way in and again in the callback by the server's
  `safeRedirectPath` (`oidc-state.ts`), which also checks its *normalised output*: `new URL`
  collapses dot-segments, so `/.//evil.com` comes out as `//evil.com`. The client's upstream
  `safeRedirectPath` in `lib/app-route.ts` has the same flaw and is not changed here.
- **`oidc-client.ts` is the only importer of `openid-client`** (6.8.2, already a dependency,
  ESM-only — loaded through Node's `require(esm)`, fine on the image's Node 26). The library checks
  state, PKCE, issuer, audience, expiry, nonce and — via `enableNonRepudiationChecks` — the ID
  token signature against the JWKS. Specs load it with `jest.mock('openid-client', () =>
  process.getBuiltinModule('node:module').createRequire(__filename)('openid-client'))`; the global
  Jest config is untouched.
- **The session is the password login's**: `SessionService.createSessionAndToken` plus
  `setAuthCookie`, extracted from `AuthController` into `auth.util.ts` — a plain `ACCESS` token and
  a `user_sessions` row. `validateSsoEnforcement` is never called on this path, and there is no MFA
  step (the EE MFA module is absent; MFA is the IdP's job). The audit calls (`USER_LOGIN` /
  `USER_CREATED` with `source: 'oidc'`) go to the fork's no-op audit service, so nothing is
  recorded anywhere visible; the server log has the link and creation lines.

**Linking** (`oidc-account.service.ts`, one transaction that first takes
`pg_advisory_xact_lock(hashtext(workspaceId:sub))`; the rules are `resolveOidcUser`, tested against
an in-memory store):
1. an `auth_accounts` row with `provider_user_id = sub`, `auth_provider_id IS NULL` ⇒ that user —
   deactivated and deleted users included, so they are refused below;
2. else, only if `email_verified === true` and the email has exactly one `@`: exactly one user with
   that email ignoring case (deactivated and deleted rows count, rows locked `FOR UPDATE`) ⇒ insert
   the link (logged with user id and sub), unless that user is already linked to a different `sub`
   (NULL `auth_provider_id` means the unique constraint cannot catch this, so the code does);
3. else create a user: `workspace.emailDomains` applies, default group, email verified, a pending
   invitation for that email is honoured (role, groups, then deleted) **only if it has not
   expired** (`expiresAt >= now`, upstream's acceptance rule; an expired one is ignored and left
   for an admin to revoke or resend), otherwise `member`.
   `insertUser` always hashes a password, so the user gets a random, never-disclosed one and
   `has_generated_password = true`. No inviter email, no billing queue (self-hosted only);
4. a disabled or deleted user, a sub linked to several users, or two email matches ⇒ refused.
   Nothing is ever reactivated or replaced.

**Deleting a member keeps their link as a tombstone.** `WorkspaceService.deleteUser` rewrites the
email to `<uuid>@deleted.docmost.com` and used to delete every `auth_accounts` row, so the next SSO
sign-in matched nothing and created a fresh member. It now deletes only rows with a non-NULL
`auth_provider_id`; the native link survives, step 1 finds the deleted user, and sign-in is refused.
The tombstone exists only if the member had signed in via SSO at least once: a member deleted
before that has no link and an anonymised email, so their first SSO sign-in still creates a fresh
account — remove their provider role as well. The tombstone keeps the IdP `sub` beside the
otherwise anonymised user row.

**Logout** ends the provider session too (otherwise a shared PC signs straight back in). The
callback keeps the raw ID token in an httpOnly cookie (path `/api/oidc`, auth-cookie expiry). After
a *successful* `POST /auth/logout`, `handleLogout` always navigates to `/api/oidc/logout`, which
redirects to the provider's `end_session_endpoint` with `id_token_hint` and
`post_logout_redirect_uri=${APP_URL}/login` — or to `/login?logout=1` when OIDC is off or there is
no ID-token cookie (a password session, e.g. the break-glass admin). So every online logout takes
one extra 302, OIDC or not. An offline logout goes straight to `/login?logout=1`. A request with a
`Sec-Fetch-Site` other than `same-origin` gets `/login?logout=1` and keeps its cookie, so another
site cannot log the user out of the provider by linking here. Browsers send that header only to
secure origins (https or localhost), so on a plain-`http:` deployment this protection does nothing.

**Operating it.**
- **Switch on `enforce_sso` at go-live**: `update workspaces set enforce_sso = true;`. Without it a
  member can change their own email (password confirmation only, no verification) to a colleague's
  address before that colleague's first SSO sign-in, and so receive the link. `enforce_sso` makes
  core refuse password login, forgot-password, invitation password sign-up and *email changes*; it
  does **not** block `POST /auth/change-password`, and a reset token issued before it was switched
  on stays valid for its 30 minutes. The login page hides the password form. The EE toggle is not
  an option (EE UI, and it requires an `auth_providers` row).
- **Break-glass:** set `enforce_sso = false` in the database. That re-enables password login for
  *every* member who has a password, not only the admin.
- **Provider preconditions**, all on the Keycloak side and all trusted blindly here: the Microsoft
  identity provider is single-tenant; its "Trust Email" means Entra's email claim is taken as
  verified; users cannot edit their email in Keycloak; the *User Client Role* mapper names the
  Docmost client (blank means roles from every client), claim `roles`, multivalued, added to the ID
  token. With `OIDC_REQUIRED_ROLE` unset and `emailDomains` empty, anyone who can authenticate at
  the realm gets a member account. Email linking gives owners and admins no special protection.
  Client: confidential, standard flow only, PKCE S256, redirect URI `<APP_URL>/api/oidc/callback`,
  post-logout redirect URI `<APP_URL>/login`.
- **Before switching on, check the member list**: a member whose Docmost email differs from the
  provider's gets a second, empty account at their first SSO sign-in.
- **Offboarding: deactivate in Docmost.** That cuts sessions, API keys and so MCP immediately (OAuth
  access tokens are rejected on the fork anyway; pinned by `jwt.strategy.spec.ts`). Removing the
  role or the user at the provider alone leaves existing sessions alive until
  `JWT_TOKEN_EXPIRES_IN` (set it to about `12h`) and API keys indefinitely. Deleting the member
  also refuses future SSO sign-ins, once they have signed in via SSO (the tombstone link above);
  otherwise remove their provider role too.
- **Re-admitting a deleted person** (a returning employee): their `sub` is refused permanently by
  the tombstone, and the user row's email is anonymised, so look the link up by `sub`:
  `delete from auth_accounts where auth_provider_id is null and provider_user_id = '<sub>';`
- **A re-created Keycloak user** has a new `sub` and is refused as "already linked to a different
  sub" until the old link is removed:
  `delete from auth_accounts where auth_provider_id is null and user_id = (select id from users where lower(email) = lower('<email>'));`

Known limitations, not fixed: the cookies do not use the `__Host-` prefix; the provider logout is a
GET redirect, not a POST; a plain-`http:` issuer is accepted with a warning; two tabs starting a
sign-in at once share one state cookie, so the first one's callback fails (a retry works); the
`/api` refusal in `safeRedirectPath` is a prefix check, so an encoded `/%61pi/...` gets through
(harmless: same origin, GET only); a browser drops a cookie over ~4 KB, so a very large ID token
silently skips the provider logout; a 429 on these GET routes renders as raw JSON.

Upstream files touched: `auth.controller.ts` (`setAuthCookie` delegates, +2 −8), `auth.util.ts`
(+16), `core.module.ts` (+2), `workspace.service.ts` (`oidcEnabled` and `deleteUser` keeps
NULL-provider links, +3 −1), `throttler-names.ts` (+2), `throttle.module.ts` (+2),
`common/helpers/utils.ts` (`/api/oidc/` redaction, +5 −1), `login-form.tsx` and
`invite-sign-up-form.tsx` (+2 each), `use-auth.ts` (+8 −2), `workspace.types.ts` (+1), en-US
`translation.json` (+3 −1), `.env.example`. Fork files touched: `logout-exit.ts` (navigation is
told whether the server logout succeeded) and its test, `sw/routes.test.ts` (pins `/api/oidc/*`
navigations as passthrough). No migration, no dependency or lockfile change, nothing on the
collaboration path.

Verified end to end against Keycloak 26.4 (`start-dev`) and the built image: link of an existing
owner by email (logged), re-login by `sub` without a duplicate link, deep-link redirect kept and a
dot-segment redirect neutralised, missing role and unverified email refused, invitation honoured,
new member in the default group, `enforce_sso` blocking password login while OIDC still signs in,
logout ending the Keycloak session (a cross-site `Sec-Fetch-Site` is ignored), a deleted member
refused through the tombstone link with no account re-created, a deactivated user's session and
sign-in both refused, 20 logins a minute from one IP without a 429.

## Templates (`core/template`)

Native replacement for the EE template server, unlocked by `Feature.TEMPLATES`. The client is
upstream's in-repo `apps/client/src/ee/template/*`; only the server was EE. The v0.98 client
needed four things the v0.97-era module lacked (`/templates/apply`, variable values,
`permissions.canEdit`, template attachments).

- **Authorization lives in `TemplateAccessService`** (own `TemplateAccessModule`, imported by
  `TemplateModule` and `AttachmentModule` — `TemplateModule` imports `AttachmentModule`, so the
  service cannot live there). Read/use: global templates for every member, space templates need
  space `Read`. Write: global ⇒ workspace admin; space ⇒ space `Edit`, and for non-admins
  `settings.templates.allowMemberTemplates`. `attachment.controller.ts` calls its
  `findEditableTemplate` for template uploads, diagram renames and diagram drafts (upstream
  `require`d the absent EE service and answered 404). `permissions.canEdit` on list/info/create/
  update must agree with `authorizeWrite` (pinned by a matrix spec).
- **`/templates/use` creates a page; `/templates/apply` never writes one.** Apply checks template
  read + `validateCanEdit` on the page (lock included) and returns the filled template, which the
  client inserts into the live collaborative editor. Use with `parentPageId` applies
  `pages/create`'s gate (edit on the parent), otherwise space `Create`.
- **Variables are substituted server-side** (`template-variables.ts`), never added to the page
  schema (the collab schema would turn them into their names). `variableValues` is keyed by the id
  of the variable's *first occurrence*, as the client form sends it; blank ⇒ the variable's name,
  multiline ⇒ `hardBreak`s, select values must be an option, 1,000,000 inserted characters and
  10,000 inserted nodes max. A
  `templateUpdatedAt` that differs from the template answers 409.
- **Template files are copied, never shared.** Use/apply copy only the files the content
  references (`findByTemplateId` ∩ `getAttachmentIds`) under new ids and rewrite the content
  (upstream's `replaceAttachmentIds` / `copyAttachmentsToPage`, best effort: a failed copy is only
  logged). Deleting a template queues `DELETE_TEMPLATE_ATTACHMENTS`; `attachments.template_id` has
  no FK, so nothing else removes them. Page copies carry no `template_id` and survive.
- **List scope:** without a `spaceId` filter, templates of archived spaces are left out except
  `currentSpaceId` (the picker's current space). Inferred from upstream's space-archive pattern.

## Export controls and DOCX export (`integrations/export`)

Flags `Feature.EXPORT_CONTROLS` and `Feature.DOCX_EXPORT`.

**Export controls needed only the flag.** The workspace and space "Disable export" toggles write
`settings.export.disabled` (licence-gated on `EXPORT_CONTROLS` when switching on), and
`PageAccessService.validateCanExport` enforces both levels on `pages/export`, `spaces/export` and
`docx-export`; the client's `useExportDisabled` disables export, copy-as-markdown and print.
**It stops downloads, not reads:** `POST /pages/info` with `format: markdown|html`, MCP `get_page`,
`GET /files/*` and client-side copy/print (UI-gated only) are not gated, and copying a page into a
space where export is allowed bypasses it.

**DOCX export** is `POST /docx-export {pageId}` (what the shipped export modal calls; pages only,
no space DOCX), serialized by upstream's vendored `pageNodeToDocxBuffer`
(`packages/editor-ext/src/lib/prosemirror-docx`). Same gates as `pages/export`. Images embed only
attachments `resolveAccessibleAttachments` allows (same space, owning page readable); any other
`src`, external URLs included, is skipped and never fetched.
Each attachment is read once per export; an image over 10 MB (by `file_size`) is skipped unread,
and images stop embedding once 50 MB is embedded (docx hashes each image in a JS array).

## Access overview (`core/access-overview`)

The admin "View access" modals for a member and a group. Upstream v0.98 shipped the client and
every repo query (`SpaceMemberRepo.getUserSpaceAccessPaginated` / `countUserSpaces` /
`getGroupSpacesPaginated` / `countGroupSpaces`, `GroupRepo.getUserGroupsPaginated` /
`countUserGroups`); only the five controllers were EE: `POST /users/access/{summary,spaces,groups}`
and `POST /groups/access/{summary,spaces}`. Unlocks `Feature.ACCESS_OVERVIEW`.

- Authorization is in `AccessOverviewService`: CASL `Manage`/`Member` or `Manage`/`Group`
  (admin/owner), checked before any lookup; targets are resolved within the workspace (else 404).
- The repo returns `roles[]` per space; the client wants the highest (`findHighestUserSpaceRole`).
  Postgres counts arrive as strings and are converted.
- **Deliberate exposure, kept from upstream:** the overview lists every space the target can
  reach, **personal spaces included**, even ones the admin cannot open (name, slug, logo, a
  "Personal space" badge; never content). This is broader than `/users/spaces`.

## Announcements (`core/announcement`)

Admin-authored banners. Upstream shipped the `announcements` table (migration `20261109T211226`),
its types, the flag and the whole client (`apps/client/src/ee/announcement`); only the endpoints
were EE. Unlocks `Feature.ANNOUNCEMENTS`; no workspace toggle (the client gates on admin role +
licence flag).

- **Routes** (`POST /api/announcements/...`): `/` (paginated list, `status` = active | archived |
  all), `create`, `update`, `archive`, `unarchive`, `delete` — `Manage/Settings` (owner/admin),
  workspace-scoped lookups. `visible` (any signed-in user) and `public` (`@Public`, workspace from
  `DomainMiddleware`, audience `everyone` only, nothing on cloud) return `{now, items}`: live
  announcements starting within 10 minutes, banner fields only.
- **Status is derived, not stored**: archived = `archived_at` set **or** `ends_at` passed;
  scheduled = start in the future; otherwise active.
- **One at a time.** Create, update and unarchive take a per-workspace advisory lock and check the
  window against every other live announcement. Same start ⇒ 409 `conflict`; a later start that
  takes over ⇒ 409 `replaces` / `replacedBy` until the client resends `replace: true`, which sets
  the earlier one's `ends_at` to the new start. These rules are the fork's reading of the client;
  the EE implementation was not available.
- **Content is rebuilt on the server** (`normalizeAnnouncementContent`): one paragraph, bold /
  italic / underline / link marks, links limited to the client's `isSafeAnnouncementHref` set,
  ≤ 500 characters. Dismissal is client-only (localStorage, keyed by a content fingerprint).

## Adopting a newer upstream release

```bash
git fetch upstream --tags
# replant our commits from the current base onto the NEW release tag:
git rebase --onto <new-tag> <current-base-tag> main
# expect pnpm-lock.yaml (see below), small import/registration collisions (keep both
# sides) and page-editor.tsx (see Offline editing) — resolve, then:
git rebase --continue
# verify (below), then:
git push --force-with-lease origin main
git tag fork-v<new-base>-1 && git push origin fork-v<new-base>-1   # → CI publishes to GHCR
```

Keep a backup branch before rebasing: `git branch backup/main-pre-<date> main`.

What the v0.98.1 rebase taught:
- **`page-editor.tsx` and the offline layer may need a redesign, not a merge.** v0.98 replaced
  y-indexeddb with `PageDraftCache`, which made the fork's sync markers, content check, dirty
  tracking and dropped-write warning redundant and broke background sync's model outright. Read
  upstream's diff of `page-editor.tsx`, `hooks/use-page-ydoc.ts`, `hooks/page-draft-cache.ts`
  and `collab-socket.ts` before resolving anything there; then re-check `draft-journals.ts`.
- Expect the same for any fork code that wraps an upstream API it does not own (the Excalidraw
  outbox against `uploadFile` and diagram versions, D2 against the code-block view). Drop fork
  commits upstream has superseded (comment resolution, the title-editor fix) rather than keeping
  them alive.
- **Check what upstream's guards expect from the fork's native replacements.** v0.98's API key
  scopes made `JwtAuthGuard` read `user.apiKey.scopes`, which EE's key service supplies and the
  native `ApiKeyService.validateApiKey` did not, so every API key got 403 in production
  (fixed in `fork-v0.98.1-2`). Upstream's guard specs mock the principal, so they can't catch it.
- **Check for committed conflict markers** (`git grep -n '^<<<<<<<\|^>>>>>>>'`). A marker in a
  `.ts` file is a TS1185 syntax error, and `tsc` then stops before type-checking anything, so a
  "clean" typecheck can be false.
- **Lockfile:** during the rebase, take `pnpm-lock.yaml` from the replanted parent at every stop
  (below), and regenerate once at the end against the final `package.json` files.

## Lockfile (pnpm) — read before regenerating

- Package manager is **pinned to `pnpm@12.21.0`** (`package.json` → `packageManager`, upstream's).
- pnpm settings live in **`pnpm-workspace.yaml`** (pnpm ≥ 11 ignores the `package.json` `pnpm`
  field) and are **load-bearing**: `overrides`, `patchedDependencies`, `minimumReleaseAge: 4320`
  (new versions must be 3 days old) and `allowBuilds`. Take upstream's set and re-add the fork's
  entries: the `vim-prosemirror@0.2.0` and `@hocuspocus/provider@4.9.0` patches and the two MCP SDK
  overrides (`express-rate-limit`, `ip-address`).
- To resolve a rebase lockfile conflict: reset the file to the already-replanted parent, then
  regenerate — this keeps every earlier resolution and adds only that commit's deps:
  ```bash
  git checkout HEAD -- pnpm-lock.yaml
  pnpm install --lockfile-only
  git add pnpm-lock.yaml && git rebase --continue
  ```
- Sanity check: `pnpm install --frozen-lockfile` must print "Lockfile is up to date". Use the
  pinned pnpm; an older `npx pnpm@…` tries to switch to the `packageManager` version.

## Docker image

v0.98.1 ships two Dockerfiles. **The fork builds `Dockerfile`** (`fork-image.yml` sets no
`file:`, and `docker-compose.local.yml` names it): upstream's `node:26-slim` multi-stage build,
pnpm only in the build stages, a runtime stage that keeps `curl` and `bash` but drops
npm/npx/corepack, runs as `node` with `NODE_OPTIONS=--no-webstorage` and `CMD ["node",
"dist/main"]`. The fork adds only `ARG BUILD_ID` / `ENV BUILD_ID` in the builder stage (the
offline query-cache buster). Upstream's own release builds **`Dockerfile.hardened`** (the DHI
base `dhi.io/node:26-debian13`, no shell, no curl, no package manager), which the fork does not
build and which has no `BUILD_ID` arg. Either way there is no `pnpm`/`npx` in the runtime image;
anything run in it is `node …`, and on the hardened image a healthcheck must be
`node -e "fetch(…)"`.

## Private `ee/` submodule

`.gitmodules` declares `apps/server/src/ee` → `https://github.com/docmost/ee` (private, upstream
only). The fork **cannot** fetch it and **does not need it** — it ships native replacements and
gates on the module's absence. Consequences:
- Build/checkout **without** the submodule. CI uses `actions/checkout` with `submodules: false`.
- The local docker build works with an empty `ee/` dir; don't try to initialize the submodule.

## Verify after any base/dependency change

```bash
# typecheck
pnpm --filter "@docmost/editor-ext" build          # build shared workspace pkg first
( cd apps/client && npx tsc --noEmit )              # expect 0 errors
( cd apps/server && npx tsc --noEmit -p tsconfig.json )   # expect 1: upstream's
#   workspace.service.spec.ts(35,19) TS2554, present on plain v0.98.1
( cd apps/server && npx jest )   # plain v0.98.1 and the fork fail the identical set,
#   38 suites / 14 tests, all upstream (e.g. undici 8 fails to load under Jest); compare lists

# end-to-end: rebuild image + boot, then run the repro
docker compose -f docker-compose.local.yml build docmost
docker compose -f docker-compose.local.yml up -d    # app on http://localhost:3000
```

**Client tests need Node ≥ 25**: v0.98's `vitest.config.ts` passes `--no-webstorage` to Node,
which older Node rejects (`bad option`), so the suite hangs or fails on an older host. Run them
under Node 26, the image's version — e.g. a `node:26` container with the repo mounted
read-only, copied in without `node_modules`, then `pnpm install --frozen-lockfile`, build
`@docmost/editor-ext`, `cd apps/client && npx vitest run`. Expect 0 failures (315 files /
3970 tests at the time of writing).

**Data-loss reproduction** (must NOT lose content): create two pages with distinct content
(e.g. a D2 block and an Excalidraw diagram), switch rapidly back and forth many times, then
reload. Content must survive. A poll of `select octet_length(ydoc), length(text_content) from
pages` should never show a populated page collapse to ~100–500 bytes with `text=0`.

**Offline/PWA checks** (see the Offline/PWA section above):

```bash
( cd apps/client && npx vite build )
test -f apps/client/dist/sw.js                              # must be at the dist ROOT
grep -c '\.html' apps/client/dist/sw.js                     # must print 0
grep -oh '0\.98\.1+[A-Za-z0-9]*' apps/client/dist/assets/*.js | head -1
# ^ the query-cache buster: must carry a build id suffix (git SHA locally,
#   BUILD_ID in CI, timestamp in arg-less Docker builds). A bare version here
#   means the buster stopped rotating — the poisoned-store condition.
```

Then, in a browser against the running container:
1. Load the app, DevTools → Application → Service Workers: `sw.js` is activated and running.
   Cache Storage shows `docmost-offline-precache-<version>-<hash>` at the core count immediately
   (133 by the v0.98.1 build output), growing to core + optional (221) as the best-effort
   warm-up finishes. No `.html` entry may ever appear.
2. `curl -I http://localhost:3000/sw.js` → `content-type: application/javascript` (**not**
   `text/html`) and `cache-control: public, max-age=0` + `ETag`. A `text/html` here means
   `sw.js` was missing from `client/dist` when the server booted.
3. Open a page containing a mermaid block and one containing a D2 block.
4. DevTools → Network → Offline, reload: the shell boots from cache with `window.CONFIG` intact
   and no chunk-load errors, **and the app renders** — sidebar tree and previously visited pages
   come from the persisted query cache (#18). A page never opened online shows the "Error
   fetching page data" empty state rather than crashing.
5. DevTools → Network → Online: the `/collab` and `/socket.io` WebSockets reconnect normally
   (the worker must never appear in their request chain).
6. Deploy a newer build, then reload an old tab: the "A new version is available" prompt
   appears, "Reload" activates the waiting worker, and `docmost-offline-precache-*` caches from
   the previous build are gone afterwards. The tab must **not** reload on its own.
   Consequence for testing: after changing the image an open tab keeps the **old** client until
   that prompt is accepted — accept it before any A/B or timing test.

Since #18 the offline diagram criterion can be checked by hand: open a page with a mermaid block
and one with a D2 block while online, go offline, reload, and reopen them. Both previews must
render with nothing fetched from the network. Re-do this if you change the precache
classification.

**Offline editing repro** (#19/#20; run the data-loss reproduction above **twice**, once with
the switch on and once off — the switch must make no difference to it):

1. Settings → Preferences → **Edit pages offline** → on. Open a page online and let it sync.
2. Go offline (`docker stop` the app container is the faithful way; DevTools → Network → Offline
   also forces `navigator.onLine=false`). The live editor stays up and a grey "Offline —
   changes are saved locally…" banner appears. Type in the body, and inside a mermaid/D2 code
   block. The page title must be non-editable with a tooltip.
3. Reload while still offline: the edits are still there and the editor is still live.
4. Meanwhile, from another account, edit the same page. Go back online: both sets of edits are
   present. `select octet_length(ydoc), length(text_content) from pages` must **grow**; a
   populated page collapsing to ~100–500 bytes with `text=0` is the regression.
5. Lock the page from the other account while the first user edits it offline (no reload), then
   reconnect: upstream rolls the edits back and a persistent red **"Changes not accepted"**
   notification appears; **Download my version** saves the offline version as Markdown.
6. Background sync: edit page C offline, navigate to page D, reconnect. C's edits reach the
   server with no re-open (`[docmost] offline resync: … (online)`), over a private socket. Lock
   a page before reconnecting instead and it appears in the indicator's "could not sync —
   review" list; nothing is discarded.
7. Open a page never visited before as the **first** page of an offline session: it must not be
   editable (it shows the "Error fetching page data" empty state).
8. Switch off ⇒ static read-only offline, no grey banner, editable title, no background push.

**Reachability repro** (the VPN case; DevTools' Offline toggle **cannot** reproduce it, because it
also forces `navigator.onLine` to `false` — which is the failure mode's whole disguise):

1. On a machine with a VPN configured, connect the VPN, then switch Wi-Fi **off** at the OS level.
2. Console: `navigator.onLine` prints `true` — the bug's starting condition. On any build before
   this fix, everything below fails here.
3. Within ~10 s the "Offline — showing saved content" pill appears, and a previously-synced page
   stays editable with the grey "changes are saved locally" banner. Network shows repeated failed
   `GET /api/health/live` requests, then a widening gap between them.
4. Switch Wi-Fi back on: within ~5 s a probe succeeds, the pill disappears, and the offline edits
   are pushed with no page re-open (`[docmost] offline resync: … (online)` in the console).
5. Server-side sanity check, on the deployment rather than in a browser:
   `curl -sS -o /dev/null -w '%{http_code}\n' https://<host>/api/health/live` must print `200`.
   Any status is survivable (any HTTP status counts as reachable); a reverse proxy that
   **black-holes** that one path is the case to care about — see the note at the end of
   **Detecting offline**.

## Deploy (GHCR)

`.github/workflows/fork-image.yml` builds multi-arch (amd64+arm64) and pushes to
`ghcr.io/dphi-space/docmost` on `fork-v*` tags, using the built-in `GITHUB_TOKEN`. Deploy by
pinning the immutable tag on the server:

```yaml
services:
  docmost:
    image: ghcr.io/dphi-space/docmost:fork-v0.98.1-1   # not `build:`
```

Tag scheme: `fork-v<upstream-base>-<iteration>` (stays clear of upstream's `v*` tags so their
Docker Hub `release.yml` never fires on ours). Also published: `:fork-latest` (moving).
