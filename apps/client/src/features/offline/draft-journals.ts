/**
 * Reading upstream's per-user draft journals (`PageDraftCache`) without
 * writing to them, to find the pages background sync has to push.
 *
 * The journals themselves are the source of truth rather than a registry the
 * editor would have to keep up to date: a draft key exists exactly until the
 * server has acknowledged that edit, in whichever tab made it, across reloads.
 * Only `page.<pageId>.user.<userId>` databases of the user passed in are ever
 * opened. The layout mirrored here (store `custom`, keys `["draft", owner, seq]`,
 * localStorage backups for writes IndexedDB refused) is upstream's and must be
 * re-checked whenever `page-draft-cache.ts` changes.
 */

import * as Y from "yjs";
import { failedPageWrites } from "@/lib/local-page-data";

const DRAFT = "draft";
// `PageDraftCache` never replays drafts recorded under this owner.
const UNREPLAYABLE_OWNER = "legacy";
const DRAFT_RANGE = () => IDBKeyRange.bound([DRAFT], [DRAFT, []]);

export function draftJournalName(pageId: string, userId: string): string {
  return `page.${pageId}.user.${userId}`;
}

/** The pre-journal y-indexeddb database of a page, written by v0.97 clients. */
export function legacyDocumentName(pageId: string): string {
  return `page.${pageId}`;
}

/**
 * Opens a database only if it already exists; resolves null when it did not.
 * The creating upgrade is aborted, and the empty database some implementations
 * keep behind anyway is deleted unless `removeShell` is false.
 *
 * Pass false for a name the editor may be creating at the same moment: the
 * deletion would queue behind the editor's open and later delete its journal.
 * The kept shell is at version 0, which the editor's open upgrades normally.
 */
function openExisting(
  idb: IDBFactory,
  name: string,
  removeShell = true,
): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let created: IDBDatabase | null = null;
    const request = idb.open(name);
    request.onupgradeneeded = (event) => {
      if (event.oldVersion === 0) created = request.result;
      request.transaction?.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = (event) => {
      if (request.error?.name !== "AbortError") return reject(request.error);
      event.preventDefault();
      if (!created) return resolve(null);
      created.close();
      if (!removeShell) return resolve(null);
      const done = () => resolve(null);
      const removal = idb.deleteDatabase(name);
      removal.onsuccess = removal.onerror = done;
      // Blocked only until the aborted connection has closed.
      setTimeout(done, 1_000);
    };
  });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Does this journal hold an edit the server has not acknowledged?
 *
 * An unreadable journal answers `unreadable` (true unless overridden): the
 * session that follows will fail and be retried, which is better than
 * forgetting a page that may hold work.
 */
export async function journalHasDrafts(
  name: string,
  idb: IDBFactory = indexedDB,
  unreadable = true,
): Promise<boolean> {
  if (failedPageWrites.read(name).size > 0) return true;
  let db: IDBDatabase | null = null;
  try {
    // Never created here: a journal deleted since it was listed stays deleted.
    db = await openExisting(idb, name, false);
    if (!db?.objectStoreNames.contains("custom")) return false;
    const keys = await result(
      db.transaction("custom").objectStore("custom").getAllKeys(DRAFT_RANGE()),
    );
    return keys.some(
      (key) => Array.isArray(key) && key[1] !== UNREPLAYABLE_OWNER,
    );
  } catch {
    return unreadable;
  } finally {
    db?.close();
  }
}

export interface ListPagesOptions {
  idb?: IDBFactory;
  /**
   * Page ids to probe when the browser cannot enumerate its databases
   * (`indexedDB.databases()` is missing before Firefox 126).
   */
  knownPageIds?: () => readonly string[];
  /**
   * Whether a journal that cannot be read is listed. Background sync lists it
   * (a failed push is retried); a user-facing count must not.
   */
  includeUnreadable?: boolean;
}

/**
 * Pages whose journal for `userId` holds unacknowledged drafts, or null when
 * the journals cannot be listed at all.
 */
export async function listPagesWithDrafts(
  userId: string,
  {
    idb = globalThis.indexedDB,
    knownPageIds,
    includeUnreadable = true,
  }: ListPagesOptions = {},
): Promise<string[] | null> {
  if (!userId || !idb) return null;
  let pageIds: string[];
  if (typeof idb.databases === "function") {
    let names: string[];
    try {
      names = (await idb.databases())
        .map((info) => info.name)
        .filter((name): name is string => Boolean(name));
    } catch {
      return null;
    }
    const suffix = `.user.${userId}`;
    pageIds = names
      .filter((name) => name.startsWith("page.") && name.endsWith(suffix))
      .map((name) => name.slice("page.".length, -suffix.length));
  } else if (knownPageIds) {
    pageIds = [...new Set(knownPageIds())];
  } else {
    return null;
  }
  pageIds = pageIds.filter((pageId) => pageId.length > 0 && !pageId.includes("."));
  const withDrafts: string[] = [];
  for (const pageId of pageIds) {
    const name = draftJournalName(pageId, userId);
    if (await journalHasDrafts(name, idb, includeUnreadable))
      withDrafts.push(pageId);
  }
  return withDrafts;
}

/**
 * The full state of a page's legacy y-indexeddb document, or null when there
 * is none. Read-only: the database is neither created nor modified.
 */
export async function readLegacyDocument(
  pageId: string,
  idb: IDBFactory = indexedDB,
): Promise<Uint8Array | null> {
  const db = await openExisting(idb, legacyDocumentName(pageId));
  if (!db) return null;
  try {
    if (!db.objectStoreNames.contains("updates")) return null;
    const updates = await result<Uint8Array[]>(
      db.transaction("updates").objectStore("updates").getAll(),
    );
    return updates.length ? Y.mergeUpdates(updates) : null;
  } finally {
    db.close();
  }
}
