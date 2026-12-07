/**
 * What happens to offline work when the *session* ends but the *user* does not.
 *
 * ## The defect this exists to fix
 *
 * `redirectToLogin()` fires on any 401 and used to call `clearOfflineData()` —
 * the explicit-logout cleanup, which deletes every `page.<pageId>` IndexedDB
 * database. Since phase 2 those databases can hold the **only** copy of the
 * user's work, and since phase 3 the dirty registry is the only index of which
 * ones do. So a token expiring while a laptop was offline, an admin revoking a
 * session, "log out all devices", or a server restart with a rotated
 * `APP_SECRET` silently and permanently destroyed unsynced edits. Verified end
 * to end before this module existed: two pages edited offline, cookie dropped,
 * reconnect — `page.*` gone, registry gone, edits never on the server.
 *
 * ## Why the two exits differ, and must keep differing
 *
 * #18 made logout cleanup non-optional for **privacy on a shared machine**, and
 * that reasoning is untouched: an explicit logout is the user saying they are
 * done with this device, and `clearOfflineData()` still erases everything for
 * it. A 401 is a different event with a different meaning — *the session
 * expired*, not *the user left*. Treating the two identically was defensible
 * when #18 was written, because a `page.*` database then held only a cached
 * copy of content the server already had. Phases 2 and 3 changed what is at
 * stake; this is a deliberate, narrow reversal of #18's stated behaviour on one
 * of its two paths, and nothing else.
 *
 * ## Preservation requires a provable owner — no exceptions
 *
 * The first version of this module preserved first and established ownership
 * later, from a localStorage note that a cleanup hook consulted. An audit
 * reached the next user's session three separate ways through that gap. So the
 * rule is now the other way round:
 *
 * > **Nothing is preserved unless this browser can say, in the same IndexedDB
 * > store as the data, whose it is.**
 *
 * No owner known, or the stamp unwritable? Then this is the logout path: erase
 * everything the fork owns, including the unsynced edits (upstream's per-user
 * draft databases are still kept). That loses work in a case that
 * should not arise — the owner is recorded on every authenticated boot,
 * unconditionally — and losing work is the lesser failure against handing it to
 * a stranger. `data-ownership.ts` carries the rest of the reasoning and the
 * reader-side refusals that back it up.
 *
 * What preservation keeps is exactly what is needed to recover the work:
 * - the `page.<pageId>` database of every page the dirty registry lists;
 * - the registry itself, stamped with its owner;
 * - the upload outbox (phase 4), whenever it holds records — its blobs are the
 *   only copy of drawings and files the server never received, and the same
 *   reasoning applies to them verbatim. An outbox record is self-contained
 *   (blob + target page + target attachment), so preserving it forces nothing
 *   else to be preserved with it. Note that the outbox is consulted
 *   *independently* of the dirty registry: an offline re-save of an existing
 *   Excalidraw diagram queues an upload without ever touching the page's Yjs
 *   document, so "no dirty pages" does not imply "no pending work".
 *
 * Everything else still goes: the dehydrated query cache, the runtime caches
 * (attachments included), every other page's database. With
 * nothing pending, the 401 path is the logout path except that upstream's
 * per-user draft databases are kept. Pages with drafts in the owner's journals
 * are named in the login-page notice alongside the registry's.
 */

import { clearOfflineData, type ClearOfflineDataDeps } from "./clear-offline-data";
import {
  readDirtyPages,
  setOfflineDataOwner,
  type DirtyPagesRead,
} from "./dirty-pages";
import { readUploadOutbox, type UploadOutboxRead } from "./upload-outbox";
import { listPagesWithDrafts } from "./draft-journals";
import { isOfflineEditingEnabled } from "./offline-editing-settings";
import { isExplicitLogoutInProgress } from "./logout-exit";
import {
  defaultOwnerStorage,
  forgetOfflineDataOwner,
  forgetPendingRecovery,
  PENDING_RECOVERY_KEY,
  readOfflineDataOwnerHint,
  type StorageLike,
} from "./owner-hint";

export {
  OFFLINE_DATA_OWNER_KEY,
  PENDING_RECOVERY_KEY,
  forgetOfflineDataOwner,
  readOfflineDataOwnerHint,
  rememberOfflineDataOwner,
} from "./owner-hint";
export type { StorageLike } from "./owner-hint";

export interface PendingRecoveryPage {
  pageId: string;
  title?: string;
}

export interface PendingRecoveryNotice {
  at: number;
  ownerUserId: string;
  pages: PendingRecoveryPage[];
  /**
   * Queued attachment uploads preserved alongside the pages (phase 4). Absent
   * in notices written before this field existed; those still validate on
   * `pages` alone. An outbox that could not be read is preserved but cannot be
   * counted — that case writes `uploads: 0` and the notice (if any) stands on
   * the pages, which matches what can honestly be claimed.
   */
  uploads?: number;
}

/** A notice is worth showing iff it names at least one page or one upload. */
export function isNoticeWorthShowing(
  notice: PendingRecoveryNotice | null | undefined,
): notice is PendingRecoveryNotice {
  if (!notice) return false;
  const pages = Array.isArray(notice.pages) ? notice.pages.length : 0;
  const uploads = typeof notice.uploads === "number" ? notice.uploads : 0;
  return pages > 0 || uploads > 0;
}

const defaultStorage = defaultOwnerStorage;

export function readPendingRecovery(
  storage: StorageLike | null = defaultStorage(),
): PendingRecoveryNotice | null {
  try {
    const raw = storage?.getItem(PENDING_RECOVERY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingRecoveryNotice;
    if (!Array.isArray(parsed?.pages)) return null;
    // Outbox-only preservation is real preserved work (an Excalidraw re-save
    // never touches the ydoc), so a notice with zero pages but a positive
    // upload count must render, not read as empty (gap #5 of the #21 review).
    return isNoticeWorthShowing(parsed) ? parsed : null;
  } catch {
    // A corrupt notice must not break the login page.
    return null;
  }
}

export function clearPendingRecovery(
  storage: StorageLike | null = defaultStorage(),
): void {
  forgetPendingRecovery(storage);
}

/** The stored notice as written; undefined when storage cannot be read. */
function readRawPendingRecovery(
  storage: StorageLike | null,
): string | null | undefined {
  try {
    return storage ? storage.getItem(PENDING_RECOVERY_KEY) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns what was stored, or undefined when nothing could be. */
function writePendingRecovery(
  notice: PendingRecoveryNotice,
  storage: StorageLike | null,
): string | undefined {
  try {
    const value = JSON.stringify(notice);
    storage?.setItem(PENDING_RECOVERY_KEY, value);
    return storage ? value : undefined;
  } catch {
    // The data is still preserved and still stamped; only the announcement is
    // lost. **Nothing downstream keys off this note** — that was the third of
    // the three leaks, where consuming the note was mistaken for settling the
    // data. See `data-ownership.ts`.
    return undefined;
  }
}

/**
 * "A session expired here and its cleanup has not finished."
 *
 * `redirectToLogin` cannot await the cleanup: it navigates at once, and the
 * navigation kills the run. Without this the login page restored the cached
 * `currentUser`, `useRedirectIfAuthenticated` sent the user back to the page,
 * which answered 401 again: a reload loop in which no cleanup ever finished.
 * While the marker is set the persister restores nothing and resumes the
 * cleanup instead; only a completed run removes it.
 */
export const SESSION_EXPIRY_PENDING_KEY = "docmost.offline.session-expiry-pending";

let running: Promise<void> | null = null;
let expiredInThisDocument = false;
const settledListeners = new Set<() => void>();

export function isSessionExpiryPending(
  storage: StorageLike | null = defaultStorage(),
): boolean {
  try {
    return storage?.getItem(SESSION_EXPIRY_PENDING_KEY) != null;
  } catch {
    return false;
  }
}

function setSessionExpiryPending(storage: StorageLike | null, pending: boolean) {
  try {
    if (pending) storage?.setItem(SESSION_EXPIRY_PENDING_KEY, String(Date.now()));
    else storage?.removeItem(SESSION_EXPIRY_PENDING_KEY);
  } catch {
    /* nothing to do */
  }
}

/** The 401 path: marks the expiry synchronously, then cleans up. */
export function beginSessionExpiry(deps: SessionExpiryDeps = {}): Promise<void> {
  const {
    storage = defaultStorage(),
    explicitLogoutInProgress = isExplicitLogoutInProgress,
  } = deps;
  if (explicitLogoutInProgress()) return Promise.resolve();
  expiredInThisDocument = true;
  setSessionExpiryPending(storage, true);
  return runSessionExpiry(deps);
}

/**
 * Finishes a cleanup that an earlier document's navigation cut short.
 *
 * Leaves query-cache persistence on: this document restored nothing, so it
 * holds nothing of the expired session to write back, and a user who signs in
 * here must still get an offline cache.
 */
export function resumeSessionExpiry(deps: SessionExpiryDeps = {}): Promise<void> {
  const { clearOfflineData: clear = clearOfflineData } = deps;
  return runSessionExpiry({
    ...deps,
    clearOfflineData: (options) =>
      clear({ ...options, stopPersistingQueryCache: () => {} }),
  });
}

// One run per document: a second 401, or the boot resume meeting one, joins it.
function runSessionExpiry(deps: SessionExpiryDeps): Promise<void> {
  const { storage = defaultStorage() } = deps;
  running ??= clearOfflineDataOnSessionExpiry(deps).then(
    () => {
      running = null;
      setSessionExpiryPending(storage, false);
      for (const listener of settledListeners) listener();
    },
    () => {
      running = null;
    },
  );
  return running;
}

/** The run in flight in this document, if any; never rejects. */
export function whenSessionExpirySettled(): Promise<void> {
  return running ?? Promise.resolve();
}

/** Called after each completed run; the login-page notice re-reads on it. */
export function onSessionExpirySettled(listener: () => void): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

/**
 * The server has confirmed a signed-in user, so a marker left by an earlier
 * document is stale. One set by a 401 in this document is not: that run may
 * still be cut short by its navigation.
 */
export function acknowledgeAuthenticatedSession(
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!expiredInThisDocument) setSessionExpiryPending(storage, false);
}

export function resetSessionExpiryForTests(): void {
  running = null;
  expiredInThisDocument = false;
  settledListeners.clear();
}

export interface SessionExpiryDeps {
  readDirtyPages?: () => Promise<DirtyPagesRead>;
  readUploadOutbox?: () => Promise<UploadOutboxRead>;
  /** Pages with drafts in this user's upstream journals; null if unlistable. */
  listDraftPages?: (userId: string) => Promise<string[] | null>;
  setOfflineDataOwner?: (ownerUserId: string) => Promise<boolean>;
  clearOfflineData?: (deps?: ClearOfflineDataDeps) => Promise<void>;
  storage?: StorageLike | null;
  now?: () => number;
  explicitLogoutInProgress?: () => boolean;
}

/**
 * The cleanup for a 401, as opposed to a logout.
 *
 * Never rejects: it runs on a document that is one statement away from a
 * full-page navigation, and a rejected promise there would be an unhandled
 * rejection and nothing more.
 */
export async function clearOfflineDataOnSessionExpiry(
  deps: SessionExpiryDeps = {},
): Promise<void> {
  const {
    readDirtyPages: read = readDirtyPages,
    readUploadOutbox: readOutbox = readUploadOutbox,
    listDraftPages = (userId) =>
      listPagesWithDrafts(userId, { includeUnreadable: false }),
    setOfflineDataOwner: stampOwner = setOfflineDataOwner,
    clearOfflineData: clear = clearOfflineData,
    storage = defaultStorage(),
    now = Date.now,
    explicitLogoutInProgress = isExplicitLogoutInProgress,
  } = deps;

  // The logout's own erase runs instead; nothing here may outlive it.
  if (explicitLogoutInProgress()) return;

  const eraseEverything = async () => {
    clearPendingRecovery(storage);
    forgetOfflineDataOwner(storage);
    // Upstream's per-user drafts survive a 401 even here; only logout deletes them.
    await clear({ keepUserDraftDatabases: true });
  };

  // Ownership first, before anything is inspected: without it there is no
  // preservation to consider, whatever the registry says.
  const ownerUserId = readOfflineDataOwnerHint(storage);
  if (!ownerUserId) {
    await eraseEverything();
    return;
  }

  // Upstream's journals are kept on every 401 path, so they are announced even
  // when the fork itself preserves nothing — but only with the switch on, since
  // only background sync sends them without the user reopening each page.
  // Listed in parallel and never awaited before the cleanup or the fork's own
  // notice: a slow or hung listing may only cost its own addition.
  const draftPageIds = isOfflineEditingEnabled(storage)
    ? listDraftPages(ownerUserId).catch(() => null)
    : Promise.resolve(null);
  const announce = async (pages: PendingRecoveryPage[], uploads: number) => {
    // A logout begun meanwhile has erased the work this would announce.
    const write = () =>
      explicitLogoutInProgress()
        ? undefined
        : writePendingRecovery({ at: now(), ownerUserId, pages, uploads }, storage);
    clearPendingRecovery(storage);
    const first = pages.length > 0 || uploads > 0 ? write() : null;
    const listed = new Set(pages.map((page) => page.pageId));
    const before = pages.length;
    for (const pageId of (await draftPageIds) ?? []) {
      if (!listed.has(pageId)) pages.push({ pageId });
      listed.add(pageId);
    }
    // Only over our own first write (or its absence): a notice dropped or
    // replaced meanwhile, by a logout or a sign-in, must stay that way.
    if (
      pages.length > before &&
      first !== undefined &&
      readRawPendingRecovery(storage) === first
    )
      write();
  };

  let pending: DirtyPagesRead;
  try {
    pending = await read();
  } catch {
    pending = { readable: false };
  }

  // The outbox is consulted with the same rules: unreadable means "I cannot
  // tell", which must preserve, and its records count as pending work even
  // when no page is dirty (an Excalidraw re-save never touches the ydoc).
  let outbox: UploadOutboxRead;
  try {
    outbox = await readOutbox();
  } catch {
    outbox = { readable: false };
  }
  const outboxHoldsWork = !outbox.readable || outbox.records.length > 0;

  if (pending.readable && pending.records.length === 0 && !outboxHoldsWork) {
    // Nothing on this device that the server does not already have. There is
    // no work to protect, so the privacy answer wins outright: the logout path,
    // minus upstream's per-user drafts.
    // Not sequenced after the erase: `clearOfflineData` drops the notice
    // before its first await, so the journal notice may land any time after.
    // The hint goes last: a run cut short here is resumed on the next boot,
    // which needs it to list the journals it announces.
    await Promise.all([
      clear({ keepUserDraftDatabases: true, forgetOwnerHint: () => {} }),
      announce([], 0),
    ]);
    // Journal drafts are preserved work too: keep the hint and stamp the owner
    // (after the erase, which clears the stamp's store), so a later run — the
    // login page's own 401 — re-announces them instead of erasing the notice.
    const journalsHoldWork = ((await draftPageIds) ?? []).length > 0;
    if (
      !journalsHoldWork ||
      explicitLogoutInProgress() ||
      !(await stampOwner(ownerUserId))
    )
      forgetOfflineDataOwner(storage);
    return;
  }

  // An unreadable registry is **not** "nothing is pending" — it is "I cannot
  // tell what is pending", and deleting every document on that basis is how the
  // original defect destroyed work. Keep them all; the owner stamp and the
  // reconcile on next sign-in still keep them out of anyone else's session.
  const preserveAllPages = !pending.readable;
  const records = pending.readable ? pending.records : [];

  if (explicitLogoutInProgress()) return;
  // Stamped *before* anything is erased, so a browser that dies mid-cleanup is
  // left holding data that is attributable rather than anonymous.
  if (!(await stampOwner(ownerUserId))) {
    await eraseEverything();
    return;
  }

  await clear({
    preservePageIds: records.map((record) => record.pageId),
    preserveAllPages,
    /**
     * The dirty-page STORE is preserved whenever *anything* is preserved —
     * including outbox-only work — because the owner stamp lives inside it
     * (`OFFLINE_DATA_OWNER_RECORD_KEY`), and `clearDirtyPages()` wipes the
     * whole store, stamp included. An earlier version cleared it in the
     * outbox-only case, which stamped the owner and then destroyed the stamp
     * in the very next call: the preserved blobs were left unattributable,
     * which is the state reconcile erases (rule 1 — the stamp beside the data
     * IS the proof). An empty-but-stamped registry is harmless: the reserved
     * key is not a page record and every listing filters it out.
     */
    preserveDirtyPages: records.length > 0 || preserveAllPages || outboxHoldsWork,
    preserveUploadOutbox: outboxHoldsWork,
    keepUserDraftDatabases: true,
  });

  await announce(
    records.map((record) => ({
      pageId: record.pageId,
      title: record.link?.title,
    })),
    // Counted only when the outbox could be read; an unreadable outbox is
    // preserved but cannot honestly be counted, and the notice must never
    // claim uploads that may not exist.
    outbox.readable ? outbox.records.length : 0,
  );
}
