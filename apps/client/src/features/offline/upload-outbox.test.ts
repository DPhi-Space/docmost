import { beforeEach, describe, expect, it } from "vitest";
import {
  blockedUploads,
  clearUploadOutbox,
  deleteSettledUpload,
  deleteUploadRecord,
  enqueueUpload,
  isUploadOutboxRecord,
  listUploadRecords,
  markUploadBlocked,
  markUploadUploaded,
  newPlaceholderAttachmentId,
  ensurePublishId,
  isPlaceholderAttachmentId,
  preserveAsReplayOnly,
  pendingFileSrc,
  publishedPredecessor,
  readUploadOutbox,
  readUploadRecord,
  selectUploadsToReplay,
  uploadsAwaitingRewrite,
  type EnqueueUploadInput,
  type UploadOutboxBackend,
  type UploadOutboxRecord,
} from "./upload-outbox";

function memoryBackend(): UploadOutboxBackend & {
  map: Map<string, UploadOutboxRecord>;
} {
  const map = new Map<string, UploadOutboxRecord>();
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => void map.set(key, value),
    del: async (key) => void map.delete(key),
    deleteIf: async (key, matches) => {
      if (matches(map.get(key))) map.delete(key);
    },
    entries: async () => [...map.entries()],
    clear: async () => map.clear(),
  };
}

function failingBackend(): UploadOutboxBackend {
  const boom = async () => {
    throw new Error("quota");
  };
  return {
    get: boom as UploadOutboxBackend["get"],
    set: boom as UploadOutboxBackend["set"],
    del: boom,
    deleteIf: boom,
    entries: boom as UploadOutboxBackend["entries"],
    clear: boom,
  };
}

function blob(text = "svg"): Blob {
  return new Blob([text], { type: "image/svg+xml" });
}

function input(overrides: Partial<EnqueueUploadInput> = {}): EnqueueUploadInput {
  return {
    attachmentId: "att-1",
    pageId: "page-1",
    kind: "excalidraw",
    nodeType: "excalidraw",
    mode: "overwrite",
    blob: blob(),
    fileName: "diagram.excalidraw.svg",
    mimeType: "image/svg+xml",
    ...overrides,
  };
}

describe("enqueueUpload", () => {
  let backend: ReturnType<typeof memoryBackend>;
  beforeEach(() => {
    backend = memoryBackend();
  });

  it("stores a pending record with both timestamps", async () => {
    expect(await enqueueUpload(input(), backend, 1_000)).toBe(true);

    expect(backend.map.get("att-1")).toMatchObject({
      attachmentId: "att-1",
      pageId: "page-1",
      status: "pending",
      createdAt: 1_000,
      updatedAt: 1_000,
    });
  });

  it("replaces the blob, keeps mode and nodeType, and requeues at the back on a re-save", async () => {
    await enqueueUpload(input(), backend, 1_000);
    const newerBlob = blob("v2");
    await enqueueUpload(
      input({ blob: newerBlob, mode: "create", nodeType: "image" }),
      backend,
      5_000,
    );

    const record = backend.map.get("att-1")!;
    expect(record.createdAt).toBe(5_000);
    expect(record.updatedAt).toBe(5_000);
    // Identity fields survive: the first enqueue decided what this record is.
    expect(record.mode).toBe("overwrite");
    expect(record.nodeType).toBe("excalidraw");
    expect(record.blob).toBe(newerBlob);
  });

  it("clears a blocked mark on re-save — the refusal was about the old body", async () => {
    await enqueueUpload(input(), backend, 1_000);
    await markUploadBlocked("att-1", "rejected", backend, 2_000);
    await enqueueUpload(input({ blob: blob("smaller") }), backend, 3_000);

    expect(backend.map.get("att-1")!.blocked).toBeUndefined();
  });

  it("resets an uploaded record to pending — the new blob supersedes it", async () => {
    await enqueueUpload(input(), backend, 1_000);
    await markUploadUploaded(
      "att-1",
      { id: "real", fileName: "f.svg", fileSize: 1, mimeType: "image/svg+xml" },
      1_000,
      backend,
    );
    await enqueueUpload(input({ blob: blob("v2") }), backend, 5_000);

    expect(backend.map.get("att-1")!.status).toBe("pending");
  });

  it("reports failure so the caller can tell the user the save did not land", async () => {
    expect(await enqueueUpload(input(), failingBackend())).toBe(false);
  });
});

describe("markUploadUploaded", () => {
  let backend: ReturnType<typeof memoryBackend>;
  beforeEach(() => {
    backend = memoryBackend();
  });

  it("keeps the blob and records the server attachment", async () => {
    await enqueueUpload(input(), backend, 1_000);
    await markUploadUploaded(
      "att-1",
      { id: "real", fileName: "f.svg", fileSize: 9, mimeType: "image/svg+xml" },
      1_000,
      backend,
    );

    const record = backend.map.get("att-1")!;
    expect(record.status).toBe("uploaded");
    expect(record.uploaded?.id).toBe("real");
    expect(record.blob).toBeDefined();
  });

  it("refuses when a newer save replaced the blob mid-upload", async () => {
    await enqueueUpload(input(), backend, 1_000);
    // The replay read the record at t=1000, then the user saved again at
    // t=2000. Marking uploaded now would discard the newer save.
    await enqueueUpload(input({ blob: blob("newer") }), backend, 2_000);
    await markUploadUploaded(
      "att-1",
      { id: "real", fileName: "f.svg", fileSize: 9, mimeType: "image/svg+xml" },
      1_000,
      backend,
    );

    expect(backend.map.get("att-1")!.status).toBe("pending");
    // The newer Excalidraw save continues from the version that just landed.
    expect(backend.map.get("att-1")!.previousAttachmentId).toBe("real");
  });

  it("no-ops on a record deleted in the meantime", async () => {
    await markUploadUploaded(
      "att-1",
      { id: "real", fileName: "f.svg", fileSize: 9, mimeType: "image/svg+xml" },
      1_000,
      backend,
    );
    expect(backend.map.size).toBe(0);
  });
});

describe("markUploadBlocked", () => {
  it("marks and keeps the record", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend, 1_000);
    await markUploadBlocked("att-1", "no-access", backend, 2_000);

    expect(backend.map.get("att-1")).toMatchObject({
      status: "pending",
      blocked: { reason: "no-access", at: 2_000 },
    });
  });

  it("no-ops when the entry is gone", async () => {
    const backend = memoryBackend();
    await markUploadBlocked("att-1", "no-access", backend, 2_000);
    expect(backend.map.size).toBe(0);
  });
});

describe("readUploadOutbox / listUploadRecords", () => {
  it("distinguishes an unreadable store from an empty one", async () => {
    expect(await readUploadOutbox(failingBackend())).toEqual({
      readable: false,
    });
    expect(await readUploadOutbox(memoryBackend())).toEqual({
      readable: true,
      records: [],
    });
  });

  it("filters malformed rows out of listings", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend, 1_000);
    backend.map.set("junk", { half: "written" } as unknown as UploadOutboxRecord);

    expect(await listUploadRecords(backend)).toHaveLength(1);
  });

  it("lists nothing from an unreadable store (session expiry uses readUploadOutbox)", async () => {
    expect(await listUploadRecords(failingBackend())).toEqual([]);
  });
});

describe("selectUploadsToReplay", () => {
  const record = (
    id: string,
    createdAt: number,
    extra: Partial<UploadOutboxRecord> = {},
  ): UploadOutboxRecord => ({
    attachmentId: id,
    pageId: "page-1",
    kind: "media",
    nodeType: "image",
    mode: "create",
    blob: blob(),
    fileName: "a.png",
    mimeType: "image/png",
    createdAt,
    updatedAt: createdAt,
    status: "pending",
    ...extra,
  });

  it("orders by createdAt and excludes uploaded records", () => {
    const records = [
      record("b", 2_000),
      record("a", 1_000),
      record("c", 3_000, { status: "uploaded" }),
    ];
    expect(
      selectUploadsToReplay(records, { includeBlocked: true }).map(
        (r) => r.attachmentId,
      ),
    ).toEqual(["a", "b"]);
  });

  it("skips blocked entries on periodic passes but keeps them on trigger passes", () => {
    const records = [
      record("a", 1_000, { blocked: { reason: "no-access", at: 1 } }),
      record("b", 2_000),
    ];
    expect(
      selectUploadsToReplay(records, { includeBlocked: false }).map(
        (r) => r.attachmentId,
      ),
    ).toEqual(["b"]);
    expect(
      selectUploadsToReplay(records, { includeBlocked: true }).map(
        (r) => r.attachmentId,
      ),
    ).toEqual(["a", "b"]);
  });

  it("never removes anything: blocked entries stay listable", () => {
    const records = [
      record("a", 1_000, { blocked: { reason: "rejected", at: 1 } }),
    ];
    expect(blockedUploads(records)).toHaveLength(1);
  });
});

describe("uploadsAwaitingRewrite", () => {
  it("selects only uploaded records that carry the server attachment", () => {
    const base: UploadOutboxRecord = {
      attachmentId: "a",
      pageId: "p",
      kind: "media",
      nodeType: "image",
      mode: "create",
      blob: blob(),
      fileName: "a.png",
      mimeType: "image/png",
      createdAt: 1,
      updatedAt: 1,
      status: "uploaded",
      uploaded: { id: "r", fileName: "a.png", fileSize: 1, mimeType: "image/png" },
    };
    expect(uploadsAwaitingRewrite([base])).toHaveLength(1);
    expect(
      uploadsAwaitingRewrite([{ ...base, status: "pending" }]),
    ).toHaveLength(0);
    expect(
      uploadsAwaitingRewrite([{ ...base, uploaded: undefined }]),
    ).toHaveLength(0);
  });
});

describe("pendingFileSrc", () => {
  it("is shaped exactly like a real attachment URL", () => {
    expect(pendingFileSrc("11111111-2222-4333-8444-555555555555", "a b.png")).toBe(
      "/api/files/11111111-2222-4333-8444-555555555555/a%20b.png",
    );
  });
});

describe("newPlaceholderAttachmentId", () => {
  it("produces a UUID shape that ATTACHMENT_URL_RE-style matchers accept", () => {
    const id = newPlaceholderAttachmentId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("deleteUploadRecord / clearUploadOutbox", () => {
  it("delete and clear are best-effort and never throw", async () => {
    await expect(deleteUploadRecord("x", failingBackend())).resolves.toBeUndefined();
    await expect(clearUploadOutbox(failingBackend())).resolves.toBeUndefined();
  });

  it("readUploadRecord filters malformed rows", async () => {
    const backend = memoryBackend();
    backend.map.set("junk", { half: "written" } as unknown as UploadOutboxRecord);
    expect(await readUploadRecord("junk", backend)).toBeUndefined();
  });
});

describe("isUploadOutboxRecord", () => {
  it("requires the identifying fields", () => {
    expect(isUploadOutboxRecord(null)).toBe(false);
    expect(isUploadOutboxRecord({})).toBe(false);
    expect(
      isUploadOutboxRecord({
        attachmentId: "a",
        pageId: "p",
        fileName: "f",
      }),
    ).toBe(true);
  });
});

describe("publishedPredecessor", () => {
  const base = {
    attachmentId: "placeholder-1",
    pageId: "page-1",
    kind: "excalidraw",
    nodeType: "excalidraw",
    blob: blob(),
    fileName: "d.excalidraw.svg",
    mimeType: "image/svg+xml",
    createdAt: 1,
    updatedAt: 1,
    status: "pending",
  } as const;

  it("is the version a placeholder record continues from — never the placeholder", () => {
    expect(
      publishedPredecessor({
        ...base,
        mode: "create",
        previousAttachmentId: "real-id",
      }),
    ).toBe("real-id");
    expect(publishedPredecessor({ ...base, mode: "create" })).toBeUndefined();
  });

  it("is the id a legacy overwrite record is keyed by, until a re-save stores one", () => {
    expect(
      publishedPredecessor({ ...base, attachmentId: "real-id", mode: "overwrite" }),
    ).toBe("real-id");
    expect(
      publishedPredecessor({
        ...base,
        attachmentId: "real-id",
        mode: "overwrite",
        previousAttachmentId: "later-id",
      }),
    ).toBe("later-id");
  });

  it("prefers what was already uploaded for the record", () => {
    expect(
      publishedPredecessor({
        ...base,
        mode: "create",
        previousAttachmentId: "real-id",
        status: "uploaded",
        uploaded: {
          id: "uploaded-id",
          fileName: "d.excalidraw.svg",
          fileSize: 1,
          mimeType: "image/svg+xml",
        },
      }),
    ).toBe("uploaded-id");
  });
});

describe("enqueueUpload — diagram lineage", () => {
  it("stores the predecessor and publish id with the blob", async () => {
    const backend = memoryBackend();
    await enqueueUpload(
      input({
        attachmentId: "placeholder-1",
        mode: "create",
        previousAttachmentId: "real-id",
        publishId: "publish-1",
      }),
      backend,
    );
    expect(await readUploadRecord("placeholder-1", backend)).toMatchObject({
      previousAttachmentId: "real-id",
      publishId: "publish-1",
    });
  });
});

describe("isPlaceholderAttachmentId", () => {
  it("tells a client placeholder from a server id", () => {
    expect(isPlaceholderAttachmentId(newPlaceholderAttachmentId())).toBe(true);
    expect(
      isPlaceholderAttachmentId("0191aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa"),
    ).toBe(false);
  });
});

describe("ensurePublishId", () => {
  it("persists a new id once and returns the stored one afterwards", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input({ attachmentId: "legacy" }), backend);
    let n = 0;
    const mint = () => `id-${++n}`;

    expect(await ensurePublishId("legacy", mint, backend)).toBe("id-1");
    expect(backend.map.get("legacy")!.publishId).toBe("id-1");
    expect(await ensurePublishId("legacy", mint, backend)).toBe("id-1");
  });

  it("still returns an id when the store fails", async () => {
    expect(await ensurePublishId("x", () => "id", failingBackend())).toBe("id");
  });
});

describe("preserveAsReplayOnly", () => {
  it("copies the blob to a fresh key with its own predecessor, ahead of the newer save", async () => {
    const backend = memoryBackend();
    // A legacy overwrite record: its predecessor is its key, which the copy
    // does not share, so it must be written out explicitly.
    await enqueueUpload(
      input({ attachmentId: "real-id", publishId: "publish-1", blob: blob("old") }),
      backend,
      1_000,
    );
    const original = backend.map.get("real-id")!;

    expect(await preserveAsReplayOnly(original, backend)).toBe(true);
    await enqueueUpload(input({ attachmentId: "real-id", blob: blob("new") }), backend, 2_000);

    const copy = [...backend.map.values()].find((r) => r.replayOnly)!;
    expect(copy.attachmentId).not.toBe("real-id");
    expect(copy).toMatchObject({
      previousAttachmentId: "real-id",
      publishId: "publish-1",
      status: "pending",
      blob: original.blob,
    });
    expect(
      selectUploadsToReplay([...backend.map.values()], { includeBlocked: true }).map(
        (r) => r.replayOnly ?? false,
      ),
    ).toEqual([true, false]);
  });

  it("reports a failed write", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend);
    expect(
      await preserveAsReplayOnly(backend.map.get("att-1")!, failingBackend()),
    ).toBe(false);
  });
});

describe("deleteSettledUpload", () => {
  const landed = { id: "real", fileName: "f.svg", fileSize: 9, mimeType: "image/svg+xml" };

  it("deletes the record it was given", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend, 1_000);
    await markUploadUploaded("att-1", landed, 1_000, backend);
    const seen = backend.map.get("att-1")!;

    await deleteSettledUpload(seen, backend);

    expect(backend.map.has("att-1")).toBe(false);
  });

  it("keeps a newer pending save written under the same key after it was read", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend, 1_000);
    await markUploadUploaded("att-1", landed, 1_000, backend);
    const seen = backend.map.get("att-1")!;
    // Another tab re-saves the diagram before the settle deletes.
    await enqueueUpload(input({ blob: blob("newer") }), backend, 2_000);

    await deleteSettledUpload(seen, backend);

    expect(backend.map.get("att-1")).toMatchObject({
      status: "pending",
      updatedAt: 2_000,
    });
  });

  it("never throws", async () => {
    const backend = memoryBackend();
    await enqueueUpload(input(), backend);
    await expect(
      deleteSettledUpload(backend.map.get("att-1")!, failingBackend()),
    ).resolves.toBeUndefined();
  });
});
