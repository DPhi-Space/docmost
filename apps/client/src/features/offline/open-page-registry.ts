/**
 * Which collaboration document the editor currently owns.
 *
 * This is the whole of the coordination between phase 2 and phase 3, and it
 * exists to guarantee one thing: **two `HocuspocusProvider`s are never attached
 * to the same `documentName` at once.** Two providers on one document would
 * mean two `IndexeddbPersistence` instances writing the same `page.<pageId>`
 * database and two sync handshakes racing each other — squarely inside the
 * class of failure the fork's version pin exists to avoid.
 *
 * It is a claim, not a lock, because the two sides are not peers. `PageEditor`
 * must always win: the user navigating to a page cannot be made to wait for a
 * background task. So the editor claims unconditionally, and the resync manager
 * both checks before starting a page and keeps checking while it runs, standing
 * down the moment the editor takes the same document.
 *
 * Module scope is the right home: exactly one `PageEditor` is mounted at a
 * time, and the manager is a per-tab singleton. Cross-*tab* exclusion is a
 * different problem with a different answer (`navigator.locks`, see
 * `resync-manager.ts`) — this file is only about one document.
 */

let openPageId: string | null = null;

/**
 * Phase 4 listens for "a page just came on screen": the deferred node-attr
 * rewrite (`pending-node-rewrite.ts`) can only run in a page's live editor,
 * so the moment it opens is the moment deferred work becomes possible.
 * Notified only on an actual change of claim, with the new value.
 */
const listeners = new Set<(pageId: string | null) => void>();

function notify(): void {
  for (const listener of listeners) listener(openPageId);
}

export function subscribeOpenPage(
  listener: (pageId: string | null) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The editor has taken this document.
 *
 * Always succeeds. A resync in flight for the same page discovers this on its
 * next poll and aborts, leaving the registry entry in place so the page is
 * picked up again later — by the editor's own provider, most likely.
 */
export function claimOpenPage(pageId: string): void {
  if (openPageId === pageId) return;
  openPageId = pageId;
  notify();
}

/**
 * The editor has let this document go.
 *
 * Releases only if the claim is still ours. `PageEditor` is not remounted
 * across navigation, so React runs the *new* page's effect before the previous
 * page's cleanup in some orderings; an unconditional clear would then wipe a
 * claim that had already been re-made for the page now on screen.
 */
export function releaseOpenPage(pageId: string): void {
  if (openPageId !== pageId) return;
  openPageId = null;
  notify();
}

export function getOpenPage(): string | null {
  return openPageId;
}

interface OpenPageDrafts {
  resumeDrafts(): Promise<void>;
}

const draftCaches = new Map<string, OpenPageDrafts>();

/**
 * The open editor's draft cache, so background sync can hand back draft
 * owners it held while the editor opened the page: `PageDraftCache` adopts
 * another owner's drafts only on authentication, and skips owners whose Web
 * Lock is held at that moment.
 */
export function registerOpenPageDrafts(
  pageId: string,
  cache: OpenPageDrafts,
): () => void {
  draftCaches.set(pageId, cache);
  return () => {
    if (draftCaches.get(pageId) === cache) draftCaches.delete(pageId);
  };
}

/**
 * Ask the open editor to adopt drafts a background session has just released.
 * Waits one task first: a Web Lock is released only after the holder's promise
 * settles. `resumeDrafts` replays nothing unless the editor may write.
 */
export async function resumeOpenPageDrafts(pageId: string): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    await draftCaches.get(pageId)?.resumeDrafts();
  } catch {
    // The editor reports its own storage errors; its next authentication retries.
  }
}

/** Test seam: module state has to be resettable between cases. */
export function resetOpenPageForTests(): void {
  openPageId = null;
  listeners.clear();
  draftCaches.clear();
}
