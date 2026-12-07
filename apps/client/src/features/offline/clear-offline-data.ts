/**
 * Erase everything this browser profile kept about the signed-in user.
 *
 * Three stores accumulate user content on disk, and until now none of them were
 * cleaned up on logout:
 *
 * 1. the dehydrated React Query cache (new in this phase — user, workspace,
 *    space tree, and the full body of every page visited);
 * 2. one y-indexeddb database per opened page, `page.<pageId>` — a pre-existing
 *    gap that has always outlived logout, and one that persisting REST content
 *    makes considerably more visible;
 * 3. the service worker's runtime caches, which include `GET /api/files/*`
 *    responses, i.e. attachments;
 * 4. the phase-2 per-page sync markers, which record which pages this user was
 *    allowed to sync — both a small disclosure and, left behind, a way for the
 *    next user of the browser to be handed an offline editor on them;
 * 5. the phase-3 dirty-page registry, which names the pages this user edited
 *    offline and, for blocked entries, their titles and space slugs. It is the
 *    most directly readable of the five — and, left behind, it would aim the
 *    next session's background sync at the previous user's pages;
 * 6. the phase-4 upload outbox, which holds the *bodies* of attachments queued
 *    offline (drawings, pasted images) — user content in full, and, left
 *    behind, uploads the next session's replay would push under the wrong
 *    identity.
 *
 * Note what deleting (5) *is not*: it does not delete the edits. Those live in
 * the `page.<pageId>` databases, which step (2) removes in the same pass. The
 * registry is an index, and it is dropped alongside what it indexes.
 *
 * ## The two exits are NOT the same, and must not be re-unified
 *
 * This function is the **explicit logout** behaviour: `handleLogout`, the user
 * saying "I am done with this machine". It erases everything, unconditionally,
 * which is what #18 specified and what privacy on a shared machine requires.
 *
 * The 401 handler (`redirectToLogin`) goes through
 * `clearOfflineDataOnSessionExpiry()` in `session-expiry.ts` instead, and
 * deliberately keeps the documents holding unpushed edits. The reason the two
 * differ is stated there in full; the short version is that #18 was written
 * before phases 2 and 3 existed, when a `page.<pageId>` database held nothing
 * but a cached copy of server content. It can now hold the **only** copy of the
 * user's work, and an expired token is not the user leaving the machine.
 *
 * Both exits end in a full-page navigation, so this runs on a document that is
 * about to die — every step is therefore best-effort and bounded, and a failure
 * in one must never prevent the others or delay the redirect.
 */

import { CACHE_PREFIX } from "./sw/cache-policy";
import {
  deletePersistedQueryCache,
  stopPersistingQueryCache,
} from "./persisted-store";
import {
  clearPageSyncMarkers,
  clearPageSyncMarkersExcept,
} from "./sync-markers";
import { clearDirtyPages } from "./dirty-pages";
import { clearUploadOutbox } from "./upload-outbox";
import { forgetOfflineDataOwner } from "./owner-hint";

/** y-indexeddb database name for a page: the editor's room name, `page.<pageId>`. */
const PAGE_DB_PREFIX = "page.";

/**
 * Upstream's per-account draft cache (`PageDraftCache`): `page.<pageId>.user.<userId>`.
 * It holds edits the server has not acknowledged yet, and upstream keeps it
 * across a 401 and deletes it only on explicit logout, so only logout deletes
 * it here. The name alone does not keep it out of another account's session:
 * online that is the collab token's `sub` check (`auth-query.tsx`), offline the
 * owner check in `offline-edit-gate.ts`.
 */
const USER_DRAFT_DB = /^page\.[^.]+\.user\.[^.]+$/;

export function isUserDraftDatabase(name: string): boolean {
  return USER_DRAFT_DB.test(name);
}

/** Precaches hold build output only — see {@link runtimeCachesToDelete}. */
const PRECACHE_PREFIX = `${CACHE_PREFIX}precache-`;

/** Never let a blocked `deleteDatabase` hold up the logout redirect. */
const DEFAULT_DELETE_TIMEOUT_MS = 2_000;

/** The narrow slice of `QueryClient` this module uses. */
export interface QueryClientLike {
  clear(): void;
  getQueryCache(): {
    getAll(): ReadonlyArray<{
      queryKey: readonly unknown[];
      state?: { data?: unknown };
    }>;
  };
}

export interface ClearOfflineDataDeps {
  /**
   * Cleared in memory as well as on disk. Optional because `redirectToLogin`
   * has no React context to reach a client through; that path relies on the
   * full-page navigation that immediately follows.
   */
  queryClient?: QueryClientLike;
  indexedDB?: IDBFactory | null;
  caches?: CacheStorage | null;
  deletePersistedQueryCache?: () => Promise<void>;
  stopPersistingQueryCache?: () => void;
  /** Phase 2's per-page "has completed a real remote sync" markers. */
  clearPageSyncMarkers?: () => Promise<void>;
  /** Phase 3's registry of pages with edits that were never pushed. */
  clearDirtyPages?: () => Promise<void>;
  /** Phase 4's queue of attachment uploads that were never pushed. */
  clearUploadOutbox?: () => Promise<void>;
  clearPageSyncMarkersExcept?: (keep: readonly string[]) => Promise<void>;
  deleteTimeoutMs?: number;
  /**
   * Page ids whose `page.<pageId>` database — and sync marker — survive this
   * call. **Only** `clearOfflineDataOnSessionExpiry` passes this, and only for
   * pages the dirty registry says hold unpushed edits.
   *
   * Empty (the default) is the explicit-logout behaviour: keep nothing.
   */
  preservePageIds?: readonly string[];
  /**
   * Keep **every** `page.*` database and every marker.
   *
   * The one case: session expiry could not read the dirty registry, so it
   * cannot say which documents hold unpushed work. "I cannot tell" must not
   * resolve to "delete them all" — that is the original defect. The data stays,
   * stamped with its owner, and `data-ownership.ts` keeps it out of anyone
   * else's session.
   */
  preserveAllPages?: boolean;
  /**
   * Keep the dirty registry. Meaningless without something to index — the
   * registry is the index of the documents being preserved, and an index
   * without its documents is worse than neither.
   */
  preserveDirtyPages?: boolean;
  /**
   * Keep the upload outbox. **Only** `clearOfflineDataOnSessionExpiry` passes
   * this, and only when the outbox holds records: the blobs are the only copy
   * of drawings and files the server never received. Unlike a `page.*`
   * database, an outbox record is self-contained (blob + target attachment),
   * so it needs no companion data preserved alongside it.
   */
  preserveUploadOutbox?: boolean;
  /**
   * Keep upstream's per-user draft databases ({@link isUserDraftDatabase}).
   * Session expiry and sign-in reconcile pass this; explicit logout does not.
   * Independent of the other `preserve*` options, and deliberately not counted
   * as "preserving something" for the owner hint: those databases are scoped
   * by upstream, not by the fork's ownership stamp.
   */
  keepUserDraftDatabases?: boolean;
  /**
   * Also drop the localStorage owner hint. On by default, because every exit
   * this function serves ends the session; session expiry re-writes it after
   * the fact when it preserves.
   */
  forgetOwnerHint?: () => void;
}

/**
 * Which of the databases the browser reports belong to a page's Yjs document.
 *
 * Pure so the naming rule is pinned by a test: it is the one piece of knowledge
 * this module shares with the collaboration code, which the fork does not touch.
 */
export function pageDatabaseNames(existing: readonly string[]): string[] {
  return existing.filter(
    (name) => name.startsWith(PAGE_DB_PREFIX) && name.length > PAGE_DB_PREFIX.length,
  );
}

/**
 * Fallback for browsers without `indexedDB.databases()`: reconstruct the page
 * database names from the query cache, which holds a `["pages", <id>]` entry
 * for every page the session touched — the legacy `page.<id>` name, plus the
 * cached current user's `page.<id>.user.<userId>` draft database.
 *
 * Those entries are keyed by both UUID and slugId (`page-query.ts:56-64`), so
 * this yields some names that were never real databases — deleting a database
 * that does not exist is a no-op, which is the right trade against leaving a
 * real one behind.
 */
export function pageDatabaseNamesFromQueryCache(
  queryClient: QueryClientLike,
): string[] {
  const queries = queryClient.getQueryCache().getAll();
  const userId = (
    queries.find((query) => query.queryKey[0] === "currentUser")?.state
      ?.data as { user?: { id?: unknown } } | undefined
  )?.user?.id;
  const names = new Set<string>();
  for (const query of queries) {
    const [root, id] = query.queryKey;
    if (root === "pages" && typeof id === "string" && id.length > 0) {
      names.add(`${PAGE_DB_PREFIX}${id}`);
      if (typeof userId === "string" && userId.length > 0) {
        names.add(`${PAGE_DB_PREFIX}${id}.user.${userId}`);
      }
    }
  }
  return [...names];
}

/**
 * Which service worker caches to drop.
 *
 * Everything the offline feature owns, **except** the build's precache. The
 * precache holds nothing but compiled application assets, and it is the thing
 * that lets the app boot with no network; dropping it would leave the next
 * session unable to start offline until the following deploy, since an already
 * activated worker never re-runs `install`. Stale precaches from earlier builds
 * are pruned by the worker's own `activate`.
 *
 * The runtime caches, by contrast, hold the last served HTML and — in the
 * `files` cache — attachment bodies, which are user content.
 */
export function runtimeCachesToDelete(existing: readonly string[]): string[] {
  return existing.filter(
    (name) => name.startsWith(CACHE_PREFIX) && !name.startsWith(PRECACHE_PREFIX),
  );
}

export async function clearOfflineData(
  deps: ClearOfflineDataDeps = {},
): Promise<void> {
  const {
    queryClient,
    indexedDB: idb = globalThis.indexedDB,
    caches: cacheStorage = globalThis.caches,
    deletePersistedQueryCache: deleteCache = deletePersistedQueryCache,
    stopPersistingQueryCache: stopPersisting = stopPersistingQueryCache,
    clearPageSyncMarkers: clearMarkers = clearPageSyncMarkers,
    clearPageSyncMarkersExcept: clearMarkersExcept = clearPageSyncMarkersExcept,
    clearDirtyPages: clearDirty = clearDirtyPages,
    clearUploadOutbox: clearOutbox = clearUploadOutbox,
    deleteTimeoutMs = DEFAULT_DELETE_TIMEOUT_MS,
    preservePageIds = [],
    preserveAllPages = false,
    preserveDirtyPages = false,
    preserveUploadOutbox = false,
    keepUserDraftDatabases = false,
    forgetOwnerHint = forgetOfflineDataOwner,
  } = deps;

  const preservingSomething =
    preserveAllPages || preservePageIds.length > 0 || preserveUploadOutbox;

  // First, before anything else: make the persister refuse further writes, so a
  // throttled write already in flight cannot restore what we are about to erase.
  stopPersisting();

  // The owner hint is a stable user identifier and belongs to the session that
  // is ending. Session expiry re-writes it afterwards for the data it keeps.
  if (!preservingSomething) forgetOwnerHint();

  // Read the page database names while the cache is still populated — the
  // fallback path derives them from it.
  const fallbackNames = queryClient
    ? pageDatabaseNamesFromQueryCache(queryClient)
    : [];

  await Promise.allSettled([
    deleteCache(),
    // A marker for a page whose document has just been deleted is precisely the
    // "marker without content" state the gate refuses to trust, so the two are
    // narrowed together or not at all.
    preserveAllPages
      ? Promise.resolve()
      : preservePageIds.length > 0
        ? clearMarkersExcept(preservePageIds)
        : clearMarkers(),
    preserveDirtyPages && preservingSomething
      ? Promise.resolve()
      : clearDirty(),
    preserveUploadOutbox ? Promise.resolve() : clearOutbox(),
    preserveAllPages
      ? Promise.resolve()
      : deletePageDatabases(
          idb,
          fallbackNames,
          deleteTimeoutMs,
          preservePageIds.map((id) => `${PAGE_DB_PREFIX}${id}`),
          keepUserDraftDatabases,
        ),
    deleteRuntimeCaches(cacheStorage),
  ]);

  queryClient?.clear();
}

async function deletePageDatabases(
  idb: IDBFactory | null | undefined,
  fallbackNames: readonly string[],
  timeoutMs: number,
  preserveNames: readonly string[] = [],
  keepUserDrafts = false,
): Promise<void> {
  if (!idb) return;

  let names: readonly string[];
  if (typeof idb.databases === "function") {
    const listed = await idb.databases();
    names = pageDatabaseNames(
      listed.map((info) => info.name).filter((n): n is string => Boolean(n)),
    );
  } else {
    names = fallbackNames;
  }

  const preserved = new Set(preserveNames);
  await Promise.allSettled(
    names
      .filter((name) => !preserved.has(name))
      .filter((name) => !(keepUserDrafts && isUserDraftDatabase(name)))
      .map((name) => deleteDatabase(idb, name, timeoutMs)),
  );
}

/**
 * `deleteDatabase` fires `blocked` and then waits indefinitely while another
 * connection is open — during logout an editor's y-indexeddb connection very
 * often still is. Resolve on the timeout instead: the deletion stays queued and
 * completes as soon as the navigation tears the connection down.
 */
function deleteDatabase(
  idb: IDBFactory,
  name: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    const settle = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      const request = idb.deleteDatabase(name);
      request.onsuccess = settle;
      request.onerror = settle;
    } catch {
      settle();
    }
  });
}

async function deleteRuntimeCaches(
  cacheStorage: CacheStorage | null | undefined,
): Promise<void> {
  if (!cacheStorage) return;
  const keys = await cacheStorage.keys();
  await Promise.allSettled(
    runtimeCachesToDelete(keys).map((name) => cacheStorage.delete(name)),
  );
}
