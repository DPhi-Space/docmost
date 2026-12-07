/**
 * Pushing one page's offline edits, and deciding what happened.
 *
 * The mechanics of opening a collaboration session live in
 * `resync-session.ts`; this file is the part with the judgement in it, and it
 * is written against a `ResyncSession` interface so the judgement can be tested
 * without a WebSocket.
 *
 * The edits are upstream's draft journal (`PageDraftCache`): a draft is
 * removed only once the server has acknowledged the packet that carried it, so
 * "nothing pending" is the evidence that the push landed, and a refusal leaves
 * every draft where it was.
 *
 * ## The outcomes
 *
 * | outcome | means | what the manager does |
 * |---|---|---|
 * | `synced` | every draft this session held was acknowledged and the journal is empty | forget the entry |
 * | `blocked` | the server answered, and refused | mark, keep, tell the user |
 * | `retry` | we never got a usable answer | leave untouched, back off |
 * | `held` | the journal's remaining drafts belong to a live tab, which pushes them itself | leave untouched, back off |
 * | `aborted` | the editor took this document | leave untouched, move on |
 *
 * `blocked` requires the server to say so: a read-only authentication, a
 * `SyncStatus(false)` answer, or an authentication failure with a token that
 * is demonstrably not expired. A network that died mid-pass, or a server that
 * never acknowledged inside the timeout, is a `retry`, never a refusal.
 */

import type { BlockedReason } from "./dirty-pages";

/** How long one page may take before the attempt is concluded. */
export const RESYNC_PAGE_TIMEOUT_MS = 30_000;
/** How often the session is sampled. */
export const RESYNC_POLL_MS = 250;

export type RetryReason =
  /** No collaboration token for the journal's user could be obtained. */
  | "no-token"
  /** The handshake never completed inside the timeout. */
  | "no-handshake"
  /** A handshake completed, but the connection died before the push landed. */
  | "connection-lost"
  /** A live connection did not acknowledge every draft inside the timeout. */
  | "no-ack"
  /** The session could not be constructed, or its journal could not be written. */
  | "session-failed";

export type PageResyncOutcome =
  | { status: "synced" }
  | { status: "blocked"; reason: BlockedReason }
  | { status: "retry"; reason: RetryReason }
  | { status: "held" }
  | { status: "aborted" };

/** One sample of a live collaboration session. */
export interface ResyncSessionSample {
  /** The socket is up. */
  connected: boolean;
  /** The document handshake completed (server sent SyncStep2). */
  synced: boolean;
  /** The latest write-authorized authentication has finished adopting drafts. */
  settled: boolean;
  /** The session's draft cache still holds unacknowledged drafts. */
  pending: boolean;
  /** The server authenticated the connection read-only. */
  readOnly: boolean;
  /** The server answered a write with `SyncStatus(false)`. */
  refused: boolean;
  /** `onAuthenticationFailed` fired; judged together with the token's expiry. */
  authenticationFailed: boolean;
  /** The draft cache reported an IndexedDB failure. */
  storageFailed: boolean;
}

export interface ResyncSession {
  sample(): ResyncSessionSample;
  /** Whether the page's journal still holds drafts, of any owner. */
  journalHasDrafts(): Promise<boolean>;
  /** Tear down socket, provider and cache. Must never throw. */
  destroy(): void;
}

export interface ResyncTarget {
  pageId: string;
  /** The verified user whose journal is pushed, and whose token pushes it. */
  userId: string;
  /** Also migrate the page's legacy y-indexeddb document into the journal. */
  legacy: boolean;
}

export interface ResyncPageDeps {
  /** May reject when `shouldAbort` turns true while it opens. */
  openSession(target: ResyncTarget, token: string): Promise<ResyncSession>;
  /** A collaboration token for `userId`; undefined if none can be had. */
  getToken(userId: string): Promise<string | undefined>;
  /** `isCollabTokenExpired`; injected so the auth verdict is testable. */
  isTokenExpired(token: string): boolean;
  /** The editor has taken this document and we must stand down. */
  shouldAbort(pageId: string): boolean;
  wait(ms: number): Promise<void>;
  now(): number;
  timeoutMs?: number;
  pollMs?: number;
}

/** Attempt one page, always tearing the session down before returning. */
export async function resyncPage(
  target: ResyncTarget,
  deps: ResyncPageDeps,
): Promise<PageResyncOutcome> {
  const {
    openSession,
    getToken,
    isTokenExpired,
    shouldAbort,
    wait,
    now,
    timeoutMs = RESYNC_PAGE_TIMEOUT_MS,
    pollMs = RESYNC_POLL_MS,
  } = deps;
  const { pageId } = target;

  if (shouldAbort(pageId)) return { status: "aborted" };

  const token = await getToken(target.userId);
  if (!token) return { status: "retry", reason: "no-token" };

  let session: ResyncSession;
  try {
    session = await openSession(target, token);
  } catch {
    // A session stands itself down when the editor takes the page while it opens.
    return shouldAbort(pageId)
      ? { status: "aborted" }
      : { status: "retry", reason: "session-failed" };
  }

  try {
    const deadline = now() + timeoutMs;
    let handshakeObserved = false;

    for (;;) {
      if (shouldAbort(pageId)) return { status: "aborted" };

      const sample = session.sample();

      if (sample.authenticationFailed) {
        return isTokenExpired(token)
          ? { status: "retry", reason: "no-token" }
          : { status: "blocked", reason: "no-access" };
      }
      if (sample.readOnly || sample.refused) {
        return { status: "blocked", reason: "not-accepted" };
      }
      if (sample.storageFailed) {
        return { status: "retry", reason: "session-failed" };
      }

      if (sample.connected && sample.synced) {
        handshakeObserved = true;
        if (sample.settled && !sample.pending) {
          return (await session.journalHasDrafts())
            ? { status: "held" }
            : { status: "synced" };
        }
      }

      if (now() >= deadline) {
        if (!handshakeObserved) return { status: "retry", reason: "no-handshake" };
        return {
          status: "retry",
          reason: sample.connected && sample.synced ? "no-ack" : "connection-lost",
        };
      }

      await wait(pollMs);
    }
  } finally {
    try {
      session.destroy();
    } catch {
      // A failed teardown must not turn a successful push into a failure.
    }
  }
}
