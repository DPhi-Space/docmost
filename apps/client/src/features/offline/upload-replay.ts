/**
 * Replaying the upload outbox — phase 4's half of a resync pass.
 *
 * Runs inside the #20 resync manager's pass, after the page loop, under the
 * same Web Lock, the same switch, and the same two ownership gates: uploads
 * ride the schedule that already exists rather than growing a second one.
 * Unlike pages there is **no open-page exclusion** — an upload is a REST
 * request that touches no collaboration provider, and replaying while the user
 * is on the page is strictly better, because the node-attr rewrite can land
 * immediately instead of deferring.
 *
 * ## Blocked vs retry
 *
 * The discriminator is HTTP-simple here (nothing like #35's handshake
 * subtlety): the server *answered* with a refusal → `blocked`, kept and
 * surfaced; anything else — transport failure, timeout, 5xx — → `retry`,
 * entry untouched, backoff. 401 is `retry` too: the axios interceptor is
 * already routing the session expiry, and that path preserves the outbox.
 *
 * ## The mid-upload re-save race
 *
 * The user can save the same diagram again while its previous blob is in
 * flight. `markUploadUploaded` refuses to mark a record whose `updatedAt`
 * moved past the snapshot this pass took, so the newer blob stays `pending`
 * and is replayed by the next pass; the upload that just finished merely
 * becomes the penultimate version on the server. Nothing is discarded. The
 * replay-only copy of the in-flight blob then replays with the same publish id
 * and predecessor, which the server answers with the version already landed.
 *
 * ## What happens after a successful upload
 *
 * The document still points at the record's id — a placeholder, or the
 * version an Excalidraw save continued from. Try the live rewrite; if it is
 * not possible right now, the record stays as `uploaded` — the service worker
 * keeps rendering it — until a later pass or `pending-node-rewrite.ts`'s
 * watcher settles it.
 */

import { v7 as uuid7 } from "uuid";
import { uploadFile } from "@/features/page/services/page-service.ts";
import type { IAttachment } from "@/features/attachments/types/attachment.types";
import { attemptPendingRewrite, type RewriteOutcome } from "./pending-node-rewrite";
import { setResyncState } from "./resync-state";
import {
  classifyUploadFailure,
  uploadBlockedReason,
} from "./upload-interception";
import {
  blockedUploads,
  deleteSettledUpload,
  deleteUploadRecord,
  ensurePublishId,
  listUploadRecords,
  markUploadBlocked,
  markUploadUploaded,
  publishedPredecessor,
  readUploadRecord,
  selectUploadsToReplay,
  type UploadOutboxRecord,
  type UploadedAttachmentInfo,
} from "./upload-outbox";

export interface UploadReplaySummary {
  attempted: number;
  /** Uploads the server accepted in this pass. */
  uploaded: number;
  /** Uploads the server refused; marked and kept. */
  blocked: number;
  /** Uploads left for a later pass: transport failures, 5xx, races. */
  deferred: number;
}

export const EMPTY_UPLOAD_SUMMARY: UploadReplaySummary = {
  attempted: 0,
  uploaded: 0,
  blocked: 0,
  deferred: 0,
};

export interface ExcalidrawPublish {
  previousAttachmentId?: string;
  publishId?: string;
}

export interface UploadReplayDeps {
  listUploadRecords: typeof listUploadRecords;
  readUploadRecord: typeof readUploadRecord;
  markUploadUploaded: (
    attachmentId: string,
    uploaded: UploadedAttachmentInfo,
    asOf: number,
  ) => Promise<void>;
  markUploadBlocked: typeof markUploadBlocked;
  deleteUploadRecord: typeof deleteUploadRecord;
  /** Deletes a settled record only if no newer save replaced it meanwhile. */
  deleteSettledUpload: typeof deleteSettledUpload;
  /** The REST upload; `diagram` present = an Excalidraw version. */
  upload: (
    file: File,
    pageId: string,
    diagram?: ExcalidrawPublish,
  ) => Promise<UploadedAttachmentInfo>;
  /** Gives a legacy record a persisted publish id before its first upload. */
  ensurePublishId: (attachmentId: string) => Promise<string>;
  attemptRewrite: (record: UploadOutboxRecord) => Promise<RewriteOutcome>;
  /** Re-checked between uploads, exactly like the page loop. */
  isOnline: () => boolean;
  publish: (records: readonly UploadOutboxRecord[]) => void;
  log: (message: string, detail?: unknown) => void;
}

/** Publish the outbox-derived slice of the pill's state. */
export function publishUploadState(
  records: readonly UploadOutboxRecord[],
): void {
  setResyncState({
    pendingUploads: records.filter((record) => record.status === "pending")
      .length,
    blockedUploads: blockedUploads(records),
  });
}

async function uploadedInfoFromAttachment(
  attachment: IAttachment,
): Promise<UploadedAttachmentInfo> {
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    mimeType: attachment.mimeType,
    updatedAt: attachment.updatedAt,
  };
}

export function createDefaultUploadReplayDeps(): UploadReplayDeps {
  return {
    listUploadRecords,
    readUploadRecord,
    markUploadUploaded: (attachmentId, uploaded, asOf) =>
      markUploadUploaded(attachmentId, uploaded, asOf),
    markUploadBlocked,
    deleteUploadRecord,
    deleteSettledUpload,
    upload: async (file, pageId, diagram) =>
      uploadedInfoFromAttachment(
        await uploadFile(
          file,
          { pageId },
          diagram ? { type: "excalidraw", ...diagram } : undefined,
        ),
      ),
    ensurePublishId: (attachmentId) => ensurePublishId(attachmentId, uuid7),
    attemptRewrite: (record) => attemptPendingRewrite(record),
    isOnline: () => true, // replaced by the manager wiring's reachability check
    publish: publishUploadState,
    log: (message, detail) => {
      if (detail === undefined) console.info(`[docmost] ${message}`);
      else console.info(`[docmost] ${message}`, detail);
    },
  };
}

/**
 * Replay the outbox once, serially, oldest first.
 *
 * Also settles any rewrites that became possible (records already `uploaded`
 * whose page is now open) so a replay pass leaves no work behind that it could
 * have finished. Never rejects.
 */
export async function replayUploadPass(
  includeBlocked: boolean,
  deps: UploadReplayDeps,
): Promise<UploadReplaySummary> {
  const summary: UploadReplaySummary = { ...EMPTY_UPLOAD_SUMMARY };

  let records: UploadOutboxRecord[];
  try {
    records = await deps.listUploadRecords();
  } catch {
    return summary;
  }
  if (records.length === 0) return summary;

  // Settle rewrites first: an `uploaded` record whose page is on screen can be
  // finished without any network at all.
  for (const record of records.filter((r) => r.status === "uploaded")) {
    await settleUploadedRecord(record, deps);
  }

  const pending = selectUploadsToReplay(records, { includeBlocked });
  summary.attempted = pending.length;
  if (pending.length > 0) {
    deps.log(
      `offline uploads: ${pending.length} queued upload(s) to push`,
      pending.map((record) => `${record.nodeType}:${record.attachmentId}`),
    );
  }

  for (const record of pending) {
    if (!deps.isOnline()) {
      summary.deferred = pending.length - summary.uploaded - summary.blocked;
      break;
    }

    const outcome = await replayOneUpload(record, deps);
    // `skipped` records vanished or were settled by other means since the
    // pass-start snapshot; they are neither success nor failure and must not
    // feed the backoff.
    if (outcome !== "skipped") summary[outcome] += 1;
  }

  try {
    deps.publish(await deps.listUploadRecords());
  } catch {
    // Presentation only; the records themselves are already settled.
  }
  return summary;
}

async function replayOneUpload(
  snapshot: UploadOutboxRecord,
  deps: UploadReplayDeps,
): Promise<"uploaded" | "blocked" | "deferred" | "skipped"> {
  /**
   * Re-read at upload time, never trust the pass-start snapshot (review
   * finding F5). The snapshot can be minutes stale behind serial uploads and
   * the page loop's timeouts, and two things can happen to a record in that
   * window: it is *settled* elsewhere (a rewrite or another tab), or it is
   * *re-saved* — the snapshot's blob was moved to a replay-only copy and the
   * fresh one is what must be pushed under this key. Re-reading shrinks the
   * race from minutes to the milliseconds of one IndexedDB round trip.
   */
  const record = await deps.readUploadRecord(snapshot.attachmentId);
  if (!record || record.status !== "pending") return "skipped";

  const asOf = record.updatedAt;
  const file = new File([record.blob], record.fileName, {
    type: record.mimeType,
  });

  let uploaded: UploadedAttachmentInfo;
  try {
    uploaded = await deps.upload(
      file,
      record.pageId,
      record.kind === "excalidraw"
        ? {
            previousAttachmentId: publishedPredecessor(record),
            publishId:
              record.publishId ??
              (await deps.ensurePublishId(record.attachmentId)),
          }
        : undefined,
    );
  } catch (error) {
    const reason = uploadBlockedReason(classifyUploadFailure(error));
    if (reason) {
      await deps.markUploadBlocked(record.attachmentId, reason);
      deps.log(
        `offline uploads: ${record.attachmentId} refused by the server`,
        reason,
      );
      return "blocked";
    }
    deps.log(`offline uploads: ${record.attachmentId} deferred`);
    return "deferred";
  }

  if (record.replayOnly) {
    // No node points at it; its bytes are now a version on the server.
    await deps.deleteUploadRecord(record.attachmentId);
    return "uploaded";
  }

  await deps.markUploadUploaded(record.attachmentId, uploaded, asOf);

  // Re-read: a save racing the upload leaves the record `pending` with a newer
  // blob, which the *next* pass replays. Only a record that really moved to
  // `uploaded` is settled further.
  const current = await deps.readUploadRecord(record.attachmentId);
  if (!current) return "uploaded";
  if (current.status !== "uploaded") {
    deps.log(
      `offline uploads: ${record.attachmentId} re-saved mid-upload, will replay again`,
    );
    return "deferred";
  }

  await settleUploadedRecord(current, deps);
  return "uploaded";
}

async function settleUploadedRecord(
  record: UploadOutboxRecord,
  deps: UploadReplayDeps,
): Promise<void> {
  const outcome = await deps.attemptRewrite(record);
  if (outcome === "rewritten" || outcome === "node-gone") {
    await deps.deleteSettledUpload(record);
  }
  // `unavailable`: the record stays, so this device keeps rendering the
  // user's drawing, until the rewrite lands on a later pass or page open.
  // Deleting it would leave the node on the old version (or a placeholder)
  // and the uploaded drawing referenced by nothing.
}
