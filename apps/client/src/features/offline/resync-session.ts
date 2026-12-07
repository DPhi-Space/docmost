/**
 * A short-lived collaboration session that pushes one page's draft journal
 * while nobody is looking at the page.
 *
 * It is wired exactly as `page-editor.tsx` wires its room, so the confirmation
 * bookkeeping stays upstream's: a `PageDraftCache` for the verified user,
 * a `PageCollabSocket` that reports every outgoing SyncStep2/Update to the
 * cache (`bindRoom`), and the provider events forwarded to `authenticated`,
 * `disconnected` and `incoming`. Drafts are therefore removed only when the
 * server acknowledges them. What differs from the editor:
 *
 * - **A private socket**, not the editor's shared one: that one is refcounted
 *   by mounted editors, and Hocuspocus throws from `attach()` when a socket
 *   already carries an authenticated provider for the same document name.
 * - **Nothing is published on a read-only connection** (`canPublish` follows
 *   the authorized scope), and a `SyncStatus(false)` is recorded, never
 *   answered with `discard()`: refused drafts stay in the journal.
 * - **Drafts owned by a live tab are left alone.** `PageDraftCache` adopts
 *   another owner's drafts only through that owner's Web Lock, which a tab
 *   holds for as long as its editor has the page open.
 * - **No awareness**, so the push shows no presence to other users.
 */

import {
  HocuspocusProvider,
  MessageType,
  WebSocketStatus,
} from "@hocuspocus/provider";
import * as Y from "yjs";
import { getCollaborationUrl } from "@/lib/config";
import { PageCollabSocket } from "@/features/editor/collab-socket";
import { PageDraftCache } from "@/features/editor/hooks/page-draft-cache";
import {
  draftJournalName,
  journalHasDrafts,
  readLegacyDocument,
} from "./draft-journals";
import type { ResyncSession, ResyncTarget } from "./resync-page";

const RESTORE_TIMEOUT_MS = 10_000;
const LEGACY_MIGRATION = Symbol("legacy page document");

export interface ResyncSessionOptions {
  url?: string;
  WebSocketPolyfill?: unknown;
  restoreTimeoutMs?: number;
  /**
   * The editor has taken the page. Checked before the journal is opened and
   * before connecting, so the session holds the journal's draft locks as
   * briefly as possible.
   */
  shouldAbort?: () => boolean;
}

class SessionAborted extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Draft journal did not open in time")),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Open a session for the target's journal, authenticated with `token`.
 *
 * Rejects only if the journal cannot be opened; a session that cannot reach
 * the server resolves normally and reports it through `sample()`.
 */
export async function openResyncSession(
  target: ResyncTarget,
  token: string,
  options: ResyncSessionOptions = {},
): Promise<ResyncSession> {
  const { pageId, userId } = target;
  let storageFailed = false;
  const cache = new PageDraftCache(pageId, userId, () => {
    storageFailed = true;
  });
  let socket: PageCollabSocket | undefined;
  let provider: HocuspocusProvider | undefined;
  let unbind: (() => void) | undefined;

  // Each step runs even if an earlier one throws: a private socket left alive
  // would keep reconnecting, and an open cache would keep its draft locks.
  const destroy = () => {
    const steps = [
      () => unbind?.(),
      () => provider?.destroy(),
      () => socket?.destroy(),
      () => cache.close(),
      () => cache.ydoc.destroy(),
    ];
    let failure: unknown;
    for (const step of steps) {
      try {
        step();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
  };
  const abortIfTaken = () => {
    if (options.shouldAbort?.()) throw new SessionAborted();
  };

  try {
    abortIfTaken();
    await withTimeout(
      cache.restore(),
      options.restoreTimeoutMs ?? RESTORE_TIMEOUT_MS,
    );
    if (target.legacy) {
      // Applied as a local edit, so the cache journals whatever the legacy
      // document holds beyond the journal as a draft of this session.
      const legacy = await readLegacyDocument(pageId);
      if (legacy) Y.applyUpdate(cache.ydoc, legacy, LEGACY_MIGRATION);
    }
    abortIfTaken();

    let connected = false;
    let writable = false;
    let readOnly = false;
    let refused = false;
    let authenticationFailed = false;
    let settled = false;
    let authentications = 0;

    socket = new PageCollabSocket({
      url: options.url ?? getCollaborationUrl(),
      WebSocketPolyfill: options.WebSocketPolyfill,
    });
    provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: `page.${pageId}`,
      document: cache.ydoc,
      token,
      awareness: null,
      onStatus: ({ status }) => {
        connected = status === WebSocketStatus.Connected;
      },
      onAuthenticated: ({ scope }) => {
        const attempt = ++authentications;
        writable = scope === "read-write";
        readOnly = !writable;
        settled = false;
        cache.authenticated(writable).then(
          () => {
            if (attempt === authentications) settled = true;
          },
          () => {
            storageFailed = true;
          },
        );
      },
      onAuthenticationFailed: () => {
        authenticationFailed = true;
      },
      onDisconnect: () => {
        writable = false;
        settled = false;
        cache.disconnected();
      },
      onMessage: ({ message }) => {
        message.readVarString();
        const type = message.readVarUint();
        if (type !== MessageType.SyncStatus || message.readVarUint() !== 0) {
          cache.incoming(message, type);
          return;
        }
        refused = true;
        // Drop the outstanding packets, so no later SyncStatus(1) can be
        // matched to the refused one and confirm its drafts.
        writable = false;
        cache.disconnected();
      },
    });
    unbind = socket.bindRoom(provider, () => writable, cache);
    provider.attach();

    const live = provider;
    return {
      sample: () => ({
        connected,
        synced: live.synced,
        settled,
        pending: cache.hasPending,
        readOnly,
        refused,
        authenticationFailed,
        storageFailed,
      }),
      journalHasDrafts: () =>
        journalHasDrafts(draftJournalName(pageId, userId)),
      destroy,
    };
  } catch (error) {
    try {
      destroy();
    } catch {
      /* nothing useful left to do */
    }
    throw error;
  }
}
