/**
 * Rewriting a pending node to its real attachment — the step that closes a
 * `create` upload's loop. Until it runs, the document points at a placeholder
 * id only this browser's outbox can answer; after it, the node is an ordinary
 * attachment reference every client can render.
 *
 * ## Deferral over ephemeral providers — the issue's explicit preference
 *
 * A rewrite is a document edit, and phase 4 makes document edits **only
 * through a live page editor**. When the page is open, the rewrite happens
 * immediately; when it is not, it waits for the next time the page opens in
 * this tab. Issue #21 names this "the simplest correct option" and it keeps
 * the fork's core promise: no code here constructs a provider session or
 * transforms a ydoc outside the editor. The cost, stated plainly in AGENTS.md:
 * until the owner of the queued upload reopens the page here, other clients
 * see the placeholder URL as a broken attachment.
 *
 * ## How the editor is reached without touching `page-editor.tsx`
 *
 * `page-editor.tsx` already publishes its live editor into `pageEditorAtom`
 * (upstream behaviour — the comment sidebar and title editor read it), and the
 * app mounts no jotai `Provider`, so the default store carries it. Reading the
 * atom from here costs zero lines in any upstream file.
 *
 * ## When "the node is gone" may be believed
 *
 * Declaring the node deleted deletes the record, and with it the only renderer
 * of the placeholder URL — so a false "gone" bricks the node forever. The
 * guards: the open-page claim must name the record's page, the editor
 * instance must agree it is showing that page (`editor.storage.pageId`), the
 * document must not be in its initial-empty state (a freshly mounted editor
 * holds one empty paragraph until its content arrives), the editor must be
 * editable (a Read-mode editor's change would not persist), and — for the
 * verdict — neither the user's draft journal for the page nor the v0.97 dirty
 * registry may hold unconfirmed edits. An editor whose drafts another tab
 * owns shows server state without this user's local edits, and the node may
 * be in those. The journal is read before the document is inspected, so a
 * draft confirmed mid-check cannot pass as absent.
 */

import { getDefaultStore } from "jotai";
import type { Editor } from "@tiptap/core";
import { pageEditorAtom } from "@/features/editor/atoms/editor-atoms";
import { getSettledUserId, offlineDataIsOurs } from "./data-ownership";
import { readDirtyPages } from "./dirty-pages";
import { draftJournalName, journalHasDrafts } from "./draft-journals";
import { isOfflineEditingEnabled } from "./offline-editing-settings";
import { uploadedNodeAttrs } from "./pending-media";
import { getOpenPage, subscribeOpenPage } from "./open-page-registry";
import {
  deleteSettledUpload,
  listUploadRecords,
  uploadsAwaitingRewrite,
  type UploadOutboxRecord,
} from "./upload-outbox";

export type RewriteOutcome =
  /** The node now carries the real attachment attrs. */
  | "rewritten"
  /** The page is on screen and loaded, and no node references the record. */
  | "node-gone"
  /** No trustworthy editor for this page right now; try again later. */
  | "unavailable";

/** The document slice the emptiness check needs; structural for tests. */
interface DocLike {
  childCount: number;
  firstChild: { isTextblock: boolean; content: { size: number } } | null;
}

/**
 * The initial-empty document a just-mounted editor holds before y-indexeddb
 * replays: exactly one empty text block. A page whose only content is the
 * pending node itself does not match (its child is not a text block), so this
 * cannot misread a media-only page as unloaded.
 */
export function isInitialEmptyDoc(doc: DocLike): boolean {
  if (doc.childCount === 0) return true;
  return (
    doc.childCount === 1 &&
    doc.firstChild !== null &&
    doc.firstChild.isTextblock &&
    doc.firstChild.content.size === 0
  );
}

/** The editor surface the rewrite uses; structural so tests need no tiptap. */
export interface RewriteEditor {
  isDestroyed: boolean;
  isEditable: boolean;
  storage: { pageId?: string };
  state: { doc: DocLike };
  commands: {
    command(fn: (props: { tr: RewriteTr }) => boolean): boolean;
  };
}

interface RewriteTr {
  doc: {
    descendants(
      visitor: (
        node: {
          type: { name: string };
          attrs: Record<string, unknown>;
        },
        pos: number,
      ) => boolean | void,
    ): void;
  };
  setNodeMarkup(
    pos: number,
    type: undefined,
    attrs: Record<string, unknown>,
  ): unknown;
}

/**
 * Rewrite every node referencing the record's placeholder id (a pending node
 * can be duplicated by copy/paste) to the uploaded attachment, merging over
 * the node's current attrs so width/align survive.
 */
export function rewritePendingNode(
  editor: RewriteEditor,
  record: UploadOutboxRecord,
): RewriteOutcome {
  const uploaded = record.uploaded;
  if (!uploaded) return "unavailable";

  try {
    let found = false;
    editor.commands.command(({ tr }) => {
      const targets: Array<{ pos: number; attrs: Record<string, unknown> }> = [];
      tr.doc.descendants((node, pos) => {
        if (node.type.name !== record.nodeType) return;
        if (node.attrs.attachmentId !== record.attachmentId) return;
        targets.push({ pos, attrs: node.attrs });
      });
      if (targets.length === 0) return false;
      found = true;
      // Descending positions so earlier rewrites cannot shift later targets.
      for (const target of targets.sort((a, b) => b.pos - a.pos)) {
        const next: Record<string, unknown> = {
          ...target.attrs,
          ...uploadedNodeAttrs(record.nodeType, uploaded),
        };
        /**
         * An Excalidraw node with no `src` renders as the "double-click to
         * edit" card; introducing one here would swap its node view. Rewrite
         * the id and leave `src` as the user's actions left it.
         */
        if (record.nodeType === "excalidraw" && !target.attrs.src) {
          delete next.src;
        }
        tr.setNodeMarkup(target.pos, undefined, next);
      }
      return true;
    });
    return found ? "rewritten" : "node-gone";
  } catch {
    return "unavailable";
  }
}

function liveEditorForPage(pageId: string): RewriteEditor | null {
  if (getOpenPage() !== pageId) return null;
  let editor: Editor | null;
  try {
    editor = getDefaultStore().get(pageEditorAtom);
  } catch {
    return null;
  }
  if (!editor || editor.isDestroyed) return null;
  const candidate = editor as unknown as RewriteEditor;
  // The atom can briefly hold the previous page's editor across navigation;
  // the instance itself must agree about which page it is showing.
  if (candidate.storage?.pageId !== pageId) return null;
  if (isInitialEmptyDoc(candidate.state.doc)) return null;
  return candidate;
}

/** Attachment ids whose diagram modal is open in this tab, with a count. */
const openDiagramSessions = new Map<string, number>();

/**
 * Hold off rewrites of a diagram while its modal is open: upstream's Save &
 * Exit refuses ("diagram changed") once the node's id moved under it. Returns
 * the release.
 */
export function holdDiagramSession(attachmentId: string): () => void {
  openDiagramSessions.set(
    attachmentId,
    (openDiagramSessions.get(attachmentId) ?? 0) + 1,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (openDiagramSessions.get(attachmentId) ?? 1) - 1;
    if (count > 0) openDiagramSessions.set(attachmentId, count);
    else openDiagramSessions.delete(attachmentId);
    if (isOfflineEditingEnabled()) void settleDeferredRewrites();
  };
}

async function pageHasUnconfirmedDrafts(pageId: string): Promise<boolean> {
  const userId = getSettledUserId();
  if (!userId) return true;
  // A v0.97 edit not yet migrated lives only in the legacy document, which
  // the editor does not show.
  const legacy = await readDirtyPages();
  if (!legacy.readable || legacy.records.some((r) => r.pageId === pageId)) {
    return true;
  }
  return journalHasDrafts(draftJournalName(pageId, userId));
}

/**
 * How many nodes of this type on the page's live editor point at the id;
 * `null` when no editor for that page can be trusted right now.
 */
export function countNodesOnOpenPage(
  pageId: string,
  nodeType: string,
  attachmentId: string,
): number | null {
  const editor = liveEditorForPage(pageId) as unknown as Editor | null;
  if (!editor) return null;
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (
      node.type.name === nodeType &&
      node.attrs.attachmentId === attachmentId
    ) {
      count += 1;
    }
  });
  return count;
}

/**
 * Try the rewrite against the page's live editor, if there is one worth
 * trusting. Deciding what to do with the outcome is the caller's job; a
 * `node-gone` answer means the caller deletes the record, so it is logged.
 */
export async function attemptPendingRewrite(
  record: UploadOutboxRecord,
  hasUnconfirmedDrafts: (pageId: string) => Promise<boolean> = pageHasUnconfirmedDrafts,
): Promise<RewriteOutcome> {
  const trusted = () => {
    if (openDiagramSessions.has(record.attachmentId)) return null;
    const editor = liveEditorForPage(record.pageId);
    return editor?.isEditable ? editor : null;
  };
  if (!trusted()) return "unavailable";
  const drafts = await hasUnconfirmedDrafts(record.pageId);
  const editor = trusted();
  if (!editor) return "unavailable";
  const outcome = rewritePendingNode(editor, record);
  if (outcome !== "node-gone") return outcome;
  if (drafts) return "unavailable";
  console.info(
    `[docmost] offline uploads: no node references ${record.attachmentId} on page ${record.pageId}; dropping it`,
  );
  return "node-gone";
}

/**
 * Settle every rewrite that can be settled right now: `rewritten` and
 * `node-gone` both delete the record — in the first case the document no
 * longer references the placeholder; in the second the user deleted the node,
 * and the uploaded attachment simply goes unreferenced, exactly as if they had
 * deleted an image moments after inserting it online.
 *
 * Does nothing until the offline data on this disk is known to be the
 * signed-in user's: records are keyed by real ids too, so a previous user's
 * record could otherwise re-point this user's node.
 */
export async function settleDeferredRewrites(
  deps: {
    listUploadRecords?: typeof listUploadRecords;
    deleteSettledUpload?: typeof deleteSettledUpload;
    attempt?: typeof attemptPendingRewrite;
    isOurs?: () => boolean;
  } = {},
): Promise<number> {
  const {
    listUploadRecords: list = listUploadRecords,
    deleteSettledUpload: remove = deleteSettledUpload,
    attempt = attemptPendingRewrite,
    isOurs = offlineDataIsOurs,
  } = deps;
  if (!isOurs()) return 0;

  let settled = 0;
  for (const record of uploadsAwaitingRewrite(await list())) {
    const outcome = await attempt(record);
    if (outcome === "rewritten" || outcome === "node-gone") {
      await remove(record);
      settled += 1;
    }
  }
  return settled;
}

/** Delays after a page opens before each rewrite attempt (y-indexeddb replay
 * and the editor's first real render land within the first few seconds). */
export const REWRITE_ATTEMPT_DELAYS_MS = [1_000, 3_000, 8_000, 15_000];

/**
 * Watch for pages opening and run the deferred rewrites for them.
 *
 * A few spaced attempts rather than one: the claim is made before the editor
 * has replayed its local document, so the first attempt commonly finds the
 * initial-empty doc and reports `unavailable`. Attempts stop early once
 * nothing for that page remains.
 *
 * Created and torn down alongside the resync manager (`use-offline-resync.ts`)
 * so the switch's "off means no listeners" promise holds.
 */
export function startPendingRewriteWatcher(
  deps: {
    subscribe?: typeof subscribeOpenPage;
    settle?: () => Promise<number>;
    onSettled?: (count: number) => void;
    setTimer?: (fn: () => void, ms: number) => number;
    clearTimer?: (handle: number) => void;
  } = {},
): () => void {
  const {
    subscribe = subscribeOpenPage,
    settle = settleDeferredRewrites,
    onSettled,
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
    clearTimer = (handle) => globalThis.clearTimeout(handle),
  } = deps;

  let timers: number[] = [];

  const cancelAll = () => {
    for (const timer of timers) clearTimer(timer);
    timers = [];
  };

  const unsubscribe = subscribe((pageId) => {
    cancelAll();
    if (!pageId) return;
    for (const delay of REWRITE_ATTEMPT_DELAYS_MS) {
      timers.push(
        setTimer(() => {
          void settle().then((count) => {
            if (count > 0) onSettled?.(count);
          });
        }, delay),
      );
    }
  });

  return () => {
    cancelAll();
    unsubscribe();
  };
}
