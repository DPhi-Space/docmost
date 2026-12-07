/**
 * The one behavioural change phase 2 makes to the editor, and the invariant that
 * keeps it out of the data-loss regression class.
 *
 * Upstream's `page-editor.tsx` renders the collaboration room only once the
 * `collab-token` query has data. That query is a live JWT and is never
 * persisted, so a tab booted or reloaded while the server is unreachable stays
 * on the static, read-only copy of the page forever. Once the room *is* mounted,
 * upstream already edits offline: `PageDraftCache` journals every local edit in
 * `page.<pageId>.user.<userId>` and replays it when a writable connection
 * authenticates. So the gate's only job is to let the room mount without a
 * token, and only when every one of the following holds:
 *
 * - the offline-editing switch is on (default off — `offline-editing-settings.ts`);
 * - **the page's draft cache restored a document** (`hasCachedDocument`): server
 *   content written by an earlier sync, or the marker upstream writes when a
 *   page synced empty. A page this browser has never synced for this user has
 *   neither, and is never editable — the invariant;
 * - the offline data on this disk is provably the signed-in user's
 *   (`data-ownership.ts`), **and that user is the one whose draft database the
 *   editor opened**. The editor takes its user from `useCurrentUser()`, which
 *   can be a restored previous account; with no token there is no `sub` check
 *   to catch that, so this comparison is the only one;
 * - the server cannot be reached (`reachability.ts`, never `navigator.onLine`).
 *
 * The last term confines every behavioural difference to sessions that cannot
 * reach the server: an ordinary online session renders exactly upstream's path
 * whether the switch is on or off.
 *
 * The room mounts with no token. `page-editor.tsx` only acquires the shared
 * socket with one, but `CollabPageEditor` still calls `socket.connect()` when
 * the tab becomes visible while the status is Disconnected; a tokenless
 * provider cannot authenticate, so that attempt edits nothing. When the token
 * arrives the room replaces the tokenless provider with an authenticated one
 * on the same `Y.Doc`, and upstream's sync and draft replay take over. Destroying the tokenless provider must not queue
 * a Close that later closes its successor — see
 * `patches/@hocuspocus__provider@4.9.0.patch`.
 */

import { useEffect, useState } from "react";
import { useOnlineStatus } from "./online-state";
import { useOfflineEditingEnabled } from "./offline-editing-settings";
import { useOfflineDataOwnerId } from "./data-ownership";
import { claimOpenPage, releaseOpenPage } from "./open-page-registry";
import { setOfflineEditingActive } from "./offline-edit-state";

export interface OfflineEditGateInput {
  featureEnabled: boolean;
  /** `usePageYdoc(...).hasCachedDocument`. */
  hasCachedDocument: boolean;
  /**
   * The offline data was settled as the editor user's own. Defaults to false
   * and stays false until reconciliation proves otherwise, so a previous
   * user's preserved data cannot open in a live editor while the cleanup is
   * still deciding.
   */
  offlineDataIsOurs: boolean;
  /** The server is reachable (`reachability.ts`). */
  isOnline: boolean;
}

/**
 * The safety predicate, kept pure so that every combination which must **not**
 * permit editing is pinned by a table-driven test.
 */
export function canEditWithoutConnection(input: OfflineEditGateInput): boolean {
  return (
    input.featureEnabled &&
    input.hasCachedDocument &&
    input.offlineDataIsOurs &&
    !input.isOnline
  );
}

/**
 * May `page-editor.tsx` mount the collaboration room before it has a token?
 *
 * Latched for the life of the page (`PageEditor` is keyed by page): when the
 * server comes back the room stays mounted until the token arrives, rather than
 * dropping the live editor back to the static copy for the length of a fetch.
 *
 * Also claims the page in `open-page-registry.ts`, switch or no switch: it is a
 * statement of fact about this tab, read by background resync and the upload
 * outbox's deferred node rewrite.
 */
export function useMountCollabRoomOffline(
  pageId: string,
  hasCachedDocument: boolean | undefined,
  /** The user whose draft database the editor opened. */
  editorUserId: string | undefined,
): boolean {
  const featureEnabled = useOfflineEditingEnabled();
  const isOnline = useOnlineStatus();
  const ownerId = useOfflineDataOwnerId();
  const editorUserIsOwner = Boolean(editorUserId) && ownerId === editorUserId;
  const allowed = canEditWithoutConnection({
    featureEnabled,
    hasCachedDocument: hasCachedDocument === true,
    offlineDataIsOurs: editorUserIsOwner,
    isOnline,
  });

  const [latched, setLatched] = useState(false);
  useEffect(() => {
    if (allowed) setLatched(true);
  }, [allowed]);

  useEffect(() => {
    setOfflineEditingActive(allowed);
  }, [allowed]);
  useEffect(() => () => setOfflineEditingActive(false), []);

  useEffect(() => {
    claimOpenPage(pageId);
    return () => releaseOpenPage(pageId);
  }, [pageId]);

  // The latch never outlives a change of user.
  return editorUserIsOwner && (allowed || latched);
}
