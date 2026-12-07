import { beforeEach, describe, expect, it } from "vitest";
import {
  replayUploadPass,
  type ExcalidrawPublish,
  type UploadReplayDeps,
  type UploadReplaySummary,
} from "./upload-replay";
import type { RewriteOutcome } from "./pending-node-rewrite";
import type {
  UploadOutboxRecord,
  UploadedAttachmentInfo,
} from "./upload-outbox";

function record(
  attachmentId: string,
  extra: Partial<UploadOutboxRecord> = {},
): UploadOutboxRecord {
  return {
    attachmentId,
    pageId: "page-1",
    kind: "media",
    nodeType: "image",
    mode: "create",
    blob: new Blob(["x"], { type: "image/png" }),
    fileName: "a.png",
    mimeType: "image/png",
    createdAt: 1,
    updatedAt: 1,
    status: "pending",
    ...extra,
  };
}

interface Harness {
  deps: UploadReplayDeps;
  store: Map<string, UploadOutboxRecord>;
  uploads: Array<{
    fileName: string;
    fileSize: number;
    pageId: string;
    diagram?: ExcalidrawPublish;
  }>;
  published: Array<readonly UploadOutboxRecord[]>;
  rewrites: string[];
}

function harness(
  records: UploadOutboxRecord[],
  options: {
    uploadResult?: () => Promise<UploadedAttachmentInfo>;
    rewriteOutcome?: RewriteOutcome;
    isOnline?: () => boolean;
  } = {},
): Harness {
  const store = new Map(records.map((r) => [r.attachmentId, r]));
  const uploads: Harness["uploads"] = [];
  const published: Harness["published"] = [];
  const rewrites: string[] = [];

  const deps: UploadReplayDeps = {
    listUploadRecords: async () => [...store.values()],
    readUploadRecord: async (id) => store.get(id),
    markUploadUploaded: async (id, uploaded, asOf) => {
      const existing = store.get(id);
      if (!existing || existing.updatedAt > asOf) return;
      store.set(id, { ...existing, status: "uploaded", uploaded, blocked: undefined });
    },
    markUploadBlocked: async (id, reason) => {
      const existing = store.get(id);
      if (existing) store.set(id, { ...existing, blocked: { reason, at: 9 } });
    },
    deleteUploadRecord: async (id) => void store.delete(id),
    deleteSettledUpload: async (seen) => {
      const current = store.get(seen.attachmentId);
      if (current?.status === "uploaded" && current.updatedAt === seen.updatedAt)
        store.delete(seen.attachmentId);
    },
    upload: async (file, pageId, diagram) => {
      uploads.push({ fileName: file.name, fileSize: file.size, pageId, diagram });
      if (options.uploadResult) return options.uploadResult();
      return {
        id: "server-id",
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type,
      };
    },
    ensurePublishId: async (id) => {
      const existing = store.get(id)!;
      const publishId = existing.publishId ?? `minted-for-${id}`;
      store.set(id, { ...existing, publishId });
      return publishId;
    },
    attemptRewrite: async (r) => {
      rewrites.push(r.attachmentId);
      return options.rewriteOutcome ?? "unavailable";
    },
    isOnline: options.isOnline ?? (() => true),
    publish: (records) => void published.push(records),
    log: () => {},
  };

  return { deps, store, uploads, published, rewrites };
}

describe("replayUploadPass", () => {
  it("uploads oldest first and marks records uploaded", async () => {
    const h = harness([
      record("b", { createdAt: 2, fileName: "b.png" }),
      record("a", { createdAt: 1, fileName: "a.png" }),
    ]);

    const summary = await replayUploadPass(true, h.deps);

    expect(h.uploads.map((u) => u.fileName)).toEqual(["a.png", "b.png"]);
    expect(summary).toMatchObject({ attempted: 2, uploaded: 2, deferred: 0 });
  });

  it("uploads media plainly and Excalidraw as a version of its real predecessor", async () => {
    const h = harness([
      record("media", { createdAt: 1 }),
      record("new-diagram", {
        createdAt: 2,
        kind: "excalidraw",
        nodeType: "excalidraw",
        publishId: "publish-1",
      }),
      record("edited-diagram", {
        createdAt: 3,
        kind: "excalidraw",
        nodeType: "excalidraw",
        previousAttachmentId: "real-id",
        publishId: "publish-2",
      }),
    ]);

    await replayUploadPass(true, h.deps);

    // A placeholder id is never sent: it names nothing on the server.
    expect(h.uploads.map((u) => u.diagram)).toEqual([
      undefined,
      { previousAttachmentId: undefined, publishId: "publish-1" },
      { previousAttachmentId: "real-id", publishId: "publish-2" },
    ]);
    // A record with its own publish id is not given another.
    expect(h.store.get("edited-diagram")?.publishId).toBe("publish-2");
  });

  it("uploads a replay-only copy as its own version, then deletes it without a rewrite", async () => {
    const h = harness(
      [
        record("copy", {
          createdAt: 1,
          kind: "excalidraw",
          nodeType: "excalidraw",
          previousAttachmentId: "real-id",
          publishId: "publish-1",
          replayOnly: true,
        }),
        record("real-id", {
          createdAt: 2,
          kind: "excalidraw",
          nodeType: "excalidraw",
          previousAttachmentId: "real-id",
          publishId: "publish-2",
        }),
      ],
      { rewriteOutcome: "unavailable" },
    );

    const summary = await replayUploadPass(true, h.deps);

    expect(h.uploads.map((u) => u.diagram)).toEqual([
      { previousAttachmentId: "real-id", publishId: "publish-1" },
      { previousAttachmentId: "real-id", publishId: "publish-2" },
    ]);
    expect(summary.uploaded).toBe(2);
    expect(h.store.has("copy")).toBe(false);
    expect(h.rewrites).toEqual(["real-id"]);
    expect(h.store.get("real-id")?.status).toBe("uploaded");
  });

  it("a newer save written while the rewrite ran (another tab) survives the settle", async () => {
    const h = harness([record("real-id", { kind: "excalidraw", nodeType: "excalidraw" })]);
    h.deps.attemptRewrite = async (r) => {
      h.store.set(r.attachmentId, {
        ...h.store.get(r.attachmentId)!,
        status: "pending",
        uploaded: undefined,
        updatedAt: 99,
      });
      return "rewritten";
    };

    await replayUploadPass(true, h.deps);

    expect(h.store.get("real-id")).toMatchObject({
      status: "pending",
      updatedAt: 99,
    });
  });

  it("keeps a create record after upload when the page is not open (deferred rewrite)", async () => {
    const h = harness([record("p1", { mode: "create" })], {
      rewriteOutcome: "unavailable",
    });

    await replayUploadPass(true, h.deps);

    const kept = h.store.get("p1");
    expect(kept?.status).toBe("uploaded");
    expect(kept?.uploaded?.id).toBe("server-id");
  });

  it("deletes a create record once the rewrite lands", async () => {
    const h = harness([record("p1", { mode: "create" })], {
      rewriteOutcome: "rewritten",
    });

    await replayUploadPass(true, h.deps);

    expect(h.store.has("p1")).toBe(false);
  });

  describe("a legacy overwrite record (written before diagrams were versioned)", () => {
    const legacy = () =>
      record("real-id", {
        mode: "overwrite",
        kind: "excalidraw",
        nodeType: "excalidraw",
      });

    it("publishes a new version of the id it is keyed by, with a publish id persisted first", async () => {
      const h = harness([legacy()]);
      let storedAtUpload: string | undefined;
      const original = h.deps.upload;
      h.deps.upload = async (file, pageId, diagram) => {
        storedAtUpload = h.store.get("real-id")?.publishId;
        return original(file, pageId, diagram);
      };

      await replayUploadPass(true, h.deps);

      expect(h.uploads[0].diagram).toEqual({
        previousAttachmentId: "real-id",
        publishId: "minted-for-real-id",
      });
      // On the record before the upload went out, so a retry dedupes.
      expect(storedAtUpload).toBe("minted-for-real-id");
    });

    it("is KEPT as uploaded when the page is not open — the node still points at the old version", async () => {
      const h = harness([legacy()], { rewriteOutcome: "unavailable" });

      await replayUploadPass(true, h.deps);

      expect(h.store.get("real-id")).toMatchObject({
        status: "uploaded",
        uploaded: { id: "server-id" },
      });
    });

    it("is deleted once the rewrite re-points the node at the new version", async () => {
      const h = harness([legacy()], { rewriteOutcome: "rewritten" });

      await replayUploadPass(true, h.deps);

      expect(h.rewrites).toEqual(["real-id"]);
      expect(h.store.has("real-id")).toBe(false);
    });
  });

  it("skips a record deleted between the snapshot and its turn (F5)", async () => {
    // The user saved the same diagram directly online mid-pass; the online
    // save retired the record. Uploading the snapshot's blob would publish
    // OLD bytes as a newer version than theirs.
    const h = harness([
      record("a", { createdAt: 1 }),
      record("b", { createdAt: 2, mode: "overwrite" }),
    ]);
    const original = h.deps.upload;
    h.deps.upload = async (file, pageId, diagram) => {
      // While "a" uploads, "b" is settled elsewhere and deleted.
      h.store.delete("b");
      return original(file, pageId, diagram);
    };

    const summary = await replayUploadPass(true, h.deps);

    expect(h.uploads.map((u) => u.fileName)).toEqual(["a.png"]);
    expect(summary).toMatchObject({ uploaded: 1, blocked: 0, deferred: 0 });
  });

  it("uploads the FRESH blob when a record was re-saved before its turn (F5)", async () => {
    const h = harness([
      record("a", { createdAt: 1 }),
      record("b", { createdAt: 2, blob: new Blob(["old"]), updatedAt: 2 }),
    ]);
    const original = h.deps.upload;
    h.deps.upload = async (file, pageId, diagram) => {
      if (h.store.get("b")?.updatedAt === 2) {
        // While "a" uploads, the user re-saves "b" with a bigger blob.
        h.store.set("b", {
          ...h.store.get("b")!,
          blob: new Blob(["much-newer-content"]),
          updatedAt: 99,
        });
      }
      return original(file, pageId, diagram);
    };

    const summary = await replayUploadPass(true, h.deps);

    // The second upload carried the fresh 18-byte blob, not the stale 3-byte
    // one, and — because asOf was re-read too — the record settles as
    // uploaded rather than looping as a phantom re-save.
    expect(h.uploads.map((u) => u.fileSize)).toEqual([1, 18]);
    expect(summary.uploaded).toBe(2);
    expect(h.store.get("b")?.status).toBe("uploaded");
  });

  it("marks a refused upload blocked and keeps the blob", async () => {
    const h = harness([record("p1")], {
      uploadResult: async () => {
        const error = new Error("forbidden") as Error & {
          response: { status: number };
        };
        error.response = { status: 403 };
        throw error;
      },
    });

    const summary = await replayUploadPass(true, h.deps);

    expect(summary.blocked).toBe(1);
    expect(h.store.get("p1")).toMatchObject({
      status: "pending",
      blocked: { reason: "no-access" },
    });
  });

  it("defers on transport failures without marking anything", async () => {
    const h = harness([record("p1")], {
      uploadResult: async () => {
        throw new Error("network down");
      },
    });

    const summary = await replayUploadPass(true, h.deps);

    expect(summary.deferred).toBe(1);
    expect(h.store.get("p1")?.blocked).toBeUndefined();
  });

  it("skips blocked records on periodic passes and retries them on trigger passes", async () => {
    const blocked = record("p1", {
      blocked: { reason: "no-access", at: 1 },
    });

    const periodic = harness([blocked]);
    await replayUploadPass(false, periodic.deps);
    expect(periodic.uploads).toHaveLength(0);

    const triggered = harness([blocked]);
    await replayUploadPass(true, triggered.deps);
    expect(triggered.uploads).toHaveLength(1);
  });

  it("stops when connectivity dies mid-pass and defers the remainder", async () => {
    let calls = 0;
    const h = harness(
      [record("a", { createdAt: 1 }), record("b", { createdAt: 2 })],
      { isOnline: () => calls++ < 1 },
    );

    const summary = await replayUploadPass(true, h.deps);

    expect(h.uploads).toHaveLength(1);
    expect(summary.deferred).toBe(1);
  });

  it("treats a record re-saved mid-upload as still pending", async () => {
    // The user saved again while the old blob was in flight; the newer blob
    // must be replayed, not marked done.
    const h = harness([record("p1", { updatedAt: 1 })]);
    const original = h.deps.upload;
    h.deps.upload = async (file, pageId, diagram) => {
      const existing = h.store.get("p1")!;
      h.store.set("p1", {
        ...existing,
        blob: new Blob(["newer"]),
        updatedAt: 99,
      });
      return original(file, pageId, diagram);
    };

    const summary = await replayUploadPass(true, h.deps);

    expect(summary.deferred).toBe(1);
    expect(h.store.get("p1")?.status).toBe("pending");
  });

  it("settles rewrites for already-uploaded records before uploading anything", async () => {
    const h = harness(
      [
        record("done", {
          status: "uploaded",
          uploaded: {
            id: "server-id",
            fileName: "a.png",
            fileSize: 1,
            mimeType: "image/png",
          },
        }),
      ],
      { rewriteOutcome: "node-gone" },
    );

    await replayUploadPass(true, h.deps);

    // The node was deleted by the user; the attachment on the server simply
    // goes unreferenced and the record has nothing left to do.
    expect(h.store.has("done")).toBe(false);
    expect(h.uploads).toHaveLength(0);
  });

  it("publishes the outbox state after the pass", async () => {
    const h = harness([record("p1")]);

    await replayUploadPass(true, h.deps);

    expect(h.published.length).toBe(1);
  });

  it("returns an empty summary for an empty outbox without publishing churn", async () => {
    const h = harness([]);

    const summary: UploadReplaySummary = await replayUploadPass(true, h.deps);

    expect(summary).toEqual({
      attempted: 0,
      uploaded: 0,
      blocked: 0,
      deferred: 0,
    });
    expect(h.published).toHaveLength(0);
  });
});
