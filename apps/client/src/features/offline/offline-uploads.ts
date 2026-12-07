/**
 * The entire surface the editor's upload call sites import from phase 4 —
 * one module, for the same reason `offline-editing.ts` exists: each touched
 * upstream file (`use-diagram-draft.tsx`, `use-diagram-editor.ts`,
 * `editor-paste-handler.tsx`) gains exactly one import statement, small enough
 * to re-create by hand if upstream ever rewrites them.
 *
 * - {@link publishDiagramOrQueue} stands in for `uploadFile` when a diagram is
 *   published, and {@link publishedDiagramSrc} for the `src` built from its
 *   result. Outside a queueing session they are upstream's; while the server
 *   is unreachable (switch on, ownership settled) an Excalidraw SVG is queued
 *   instead.
 * - {@link diagramDraftsUnreachable} lets the diagram editor skip upstream's
 *   server-side draft read and autosave while Excalidraw saves are queued —
 *   both would only fail.
 * - {@link useHoldDiagramRewrites} keeps the replay from re-pointing a diagram
 *   whose modal is open.
 * - {@link queueMediaFilesOffline} sits at the top of the paste/drop file
 *   branches. It answers `false` — do the upstream thing — in every session
 *   except a queueing one, where it enqueues each file and inserts a pending
 *   node rendered by the service worker from the outbox blob.
 *
 * A queued save is announced once ("Saved on this device…"), because unlike a
 * text edit there is no grey phase-2 banner attached to an upload. A queue
 * *failure* (quota, private browsing) is announced and the publish throws, so
 * the diagram modal stays open exactly as it does for a failed upload.
 */

import { useEffect } from "react";
import type { Editor } from "@tiptap/core";
import type { UploadTarget } from "@docmost/editor-ext";
import { notifications } from "@mantine/notifications";
import i18n from "@/i18n.ts";
import { formatBytes } from "@/lib";
import { getFileUploadSizeLimit } from "@/lib/config.ts";
import { uploadFile } from "@/features/page/services/page-service.ts";
import type {
  DiagramType,
  IAttachment,
} from "@/features/attachments/types/attachment.types";
import { resolveDirtyPageLink } from "./dirty-page-link";
import { isOfflineEditingEnabled } from "./offline-editing-settings";
import {
  countNodesOnOpenPage,
  holdDiagramSession,
} from "./pending-node-rewrite";
import {
  insertPendingNode,
  pendingNodeAttrs,
  probeImageDimensions,
} from "./pending-media";
import { publishUploadState } from "./upload-replay";
import {
  deleteUploadRecord,
  enqueueUpload,
  isPlaceholderAttachmentId,
  listUploadRecords,
  newPlaceholderAttachmentId,
  pendingFileSrc,
  preserveAsReplayOnly,
  publishedPredecessor,
  readUploadRecord,
} from "./upload-outbox";
import {
  classifyUploadFailure,
  mediaNodeTypeForFile,
  shouldQueueAfterFailure,
  shouldQueueUploadsOffline,
} from "./upload-interception";

export interface DiagramPublishOptions {
  type: DiagramType;
  previousAttachmentId?: string;
  publishId?: string;
}

function notifyQueued(message: string): void {
  notifications.show({ color: "blue", message: i18n.t(message) });
}

/** Recount the outbox for the pill; best-effort, never awaited by callers. */
export async function publishUploadOutboxState(): Promise<void> {
  publishUploadState(await listUploadRecords());
}

/** True while upstream's server-side Excalidraw drafts cannot be reached. */
export function diagramDraftsUnreachable(type: DiagramType): boolean {
  return type === "excalidraw" && shouldQueueUploadsOffline();
}

/** See `holdDiagramSession`. Mounted for as long as a diagram modal is open. */
export function useHoldDiagramRewrites(attachmentId: string | undefined): void {
  useEffect(
    () => (attachmentId ? holdDiagramSession(attachmentId) : undefined),
    [attachmentId],
  );
}

const queuedPublishes = new WeakSet<IAttachment>();

/**
 * The `src` a published diagram node gets: upstream's URL, plus a fresh
 * cache-buster for a queued save — its id does not change, and the node view
 * reloads the image only when `src` does.
 */
export function publishedDiagramSrc(attachment: IAttachment): string {
  const src = pendingFileSrc(attachment.id, attachment.fileName);
  return queuedPublishes.has(attachment) ? `${src}?t=${Date.now()}` : src;
}

/**
 * `uploadFile` for a diagram publish, queueing an Excalidraw SVG while the
 * server is unreachable.
 *
 * A queued save is keyed by the id the node already has, so the node keeps it
 * and collaborators keep seeing that version until the replay re-points it.
 * A blob still waiting under that key is first kept as a replay-only copy, so
 * every offline save becomes a version, as every publish does online. A new
 * diagram gets a placeholder, and so does a node whose id other nodes on the
 * page share (same-page copies keep one id) or that cannot be counted: only
 * the edited block is re-pointed.
 *
 * The predecessor sent to the server comes from the node's outbox record when
 * it has one (`publishedPredecessor`), so a placeholder never reaches the
 * server. That lookup is read-only and also runs with the switch off for a
 * placeholder id; a placeholder whose record is gone publishes as a new
 * diagram rather than failing.
 *
 * A transport failure in an apparently-online session reroutes into the
 * queue when queueing is available; a server answer is always rethrown.
 */
export async function publishDiagramOrQueue(
  file: File,
  target: UploadTarget,
  options: DiagramPublishOptions,
): Promise<IAttachment> {
  if (options.type !== "excalidraw" || !("pageId" in target)) {
    return uploadFile(file, target, options);
  }

  const nodeId = options.previousAttachmentId;
  const queueingEnabled = isOfflineEditingEnabled();
  const record =
    nodeId && (queueingEnabled || isPlaceholderAttachmentId(nodeId))
      ? await readUploadRecord(nodeId)
      : undefined;
  // A record of another page (the node was copied) is not this node's.
  const own = record?.pageId === target.pageId ? record : undefined;
  const publish: DiagramPublishOptions = {
    ...options,
    previousAttachmentId: own
      ? publishedPredecessor(own)
      : nodeId && !isPlaceholderAttachmentId(nodeId)
        ? nodeId
        : undefined,
  };

  if (!queueingEnabled) return uploadFile(file, target, publish);

  if (!shouldQueueUploadsOffline()) {
    try {
      return await uploadFile(file, target, publish);
    } catch (error) {
      const failure = classifyUploadFailure(error);
      if (!shouldQueueAfterFailure(failure, shouldQueueUploadsOffline())) {
        throw error;
      }
    }
  }

  const keepId =
    nodeId &&
    (!record || own) &&
    countNodesOnOpenPage(target.pageId, "excalidraw", nodeId) === 1;
  const id = keepId ? nodeId : newPlaceholderAttachmentId();
  const mimeType = file.type || "image/svg+xml";
  const preserved =
    !keepId || own?.status !== "pending" || (await preserveAsReplayOnly(own));
  const stored =
    preserved &&
    (await enqueueUpload({
      attachmentId: id,
      pageId: target.pageId,
      kind: "excalidraw",
      nodeType: "excalidraw",
      mode: "create",
      blob: file,
      fileName: file.name,
      mimeType,
      link: resolveDirtyPageLink(target.pageId),
      previousAttachmentId: publish.previousAttachmentId,
      publishId: publish.publishId,
    }));
  if (!stored) {
    notifications.show({
      color: "red",
      message: i18n.t(
        "Could not save the drawing on this device — storage is unavailable.",
      ),
    });
    throw new Error("offline upload outbox write failed");
  }

  void publishUploadOutboxState();
  notifyQueued(
    "Drawing saved on this device — it will upload when you're back online.",
  );
  const attachment = {
    id,
    fileName: file.name,
    fileSize: file.size,
    mimeType,
  } as IAttachment;
  queuedPublishes.add(attachment);
  return attachment;
}

/**
 * Queue pasted/dropped files while the server is unreachable.
 *
 * Returns `false` in every session where queueing is off — the call sites then
 * run the upstream upload actions untouched, which is what makes this a
 * two-line intercept per call site. Returns `true` after taking ownership of
 * the files: each one is size-checked (mirroring the upstream validators),
 * written to the outbox, and inserted as a node whose `src` the service worker
 * answers from the queued blob.
 *
 * Enqueue-then-insert, in that order, per file: a node pointing at a blob that
 * failed to store would render as broken *and* replay nothing.
 */
export function queueMediaFilesOffline(
  editor: Editor,
  files: readonly File[],
  pos: number,
  pageId: string,
): boolean {
  if (!shouldQueueUploadsOffline()) return false;
  if (!files.length) return false;

  void (async () => {
    for (const file of files) {
      await queueOneMediaFile(editor, file, pos, pageId);
    }
    void publishUploadOutboxState();
  })();

  return true;
}

async function queueOneMediaFile(
  editor: Editor,
  file: File,
  pos: number,
  pageId: string,
): Promise<void> {
  if (file.size > getFileUploadSizeLimit()) {
    notifications.show({
      color: "red",
      message: i18n.t("File exceeds the {{limit}} attachment limit", {
        limit: formatBytes(getFileUploadSizeLimit()),
      }),
    });
    return;
  }

  const nodeType = mediaNodeTypeForFile(file.type);
  const id = newPlaceholderAttachmentId();

  const stored = await enqueueUpload({
    attachmentId: id,
    pageId,
    kind: "media",
    nodeType,
    mode: "create",
    blob: file,
    fileName: file.name || "file",
    mimeType: file.type || "application/octet-stream",
    link: resolveDirtyPageLink(pageId),
  });

  if (!stored) {
    notifications.show({
      color: "red",
      message: i18n.t(
        "Could not save {{name}} on this device — storage is unavailable.",
        { name: file.name || "the file" },
      ),
    });
    return;
  }

  const dimensions =
    nodeType === "image" ? await probeImageDimensions(file) : undefined;

  const inserted = insertPendingNode(
    editor,
    pos,
    nodeType,
    pendingNodeAttrs(nodeType, {
      attachmentId: id,
      fileName: file.name || "file",
      fileSize: file.size,
      mimeType: file.type || "application/octet-stream",
      dimensions,
    }),
  );

  if (!inserted) {
    // No node means no rewrite target and nothing rendering the blob; the
    // record would replay into an attachment nothing references. Withdraw it —
    // and say plainly that the file was NOT saved, since the blob is gone.
    await deleteUploadRecord(id);
    notifications.show({
      color: "red",
      message: i18n.t(
        "{{name}} was not saved — it could not be inserted into the page.",
        { name: file.name || "The file" },
      ),
    });
    return;
  }

  notifyQueued(
    "Saved on this device — the file will upload when you're back online.",
  );
}

/** Re-exported so the touched call sites need exactly one import. */
export { shouldQueueUploadsOffline } from "./upload-interception";
