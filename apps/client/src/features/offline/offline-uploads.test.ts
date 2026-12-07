/**
 * The diagram publish seam (`publishDiagramOrQueue`): with the switch off it
 * is upstream's `uploadFile` apart from never sending a placeholder; offline
 * it queues under the node's own id (a placeholder only for a new diagram);
 * and no path ever deletes a queued record, which may be the only copy of the
 * drawing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const uploadFile = vi.fn();
vi.mock("@/features/page/services/page-service.ts", () => ({
  uploadFile: (...args: unknown[]) => uploadFile(...args),
}));
vi.mock("@mantine/notifications", () => ({
  notifications: { show: vi.fn() },
}));
vi.mock("@/i18n.ts", () => ({
  default: { t: (key: string) => key },
}));
vi.mock("@/lib", () => ({ formatBytes: (n: number) => `${n}B` }));
vi.mock("@/lib/config.ts", () => ({
  getFileUploadSizeLimit: () => 1024 * 1024,
}));
vi.mock("./dirty-page-link", () => ({
  resolveDirtyPageLink: () => undefined,
}));
vi.mock("./upload-replay", () => ({
  publishUploadState: vi.fn(),
}));

const isOfflineEditingEnabled = vi.fn(() => true);
vi.mock("./offline-editing-settings", () => ({
  isOfflineEditingEnabled: () => isOfflineEditingEnabled(),
}));

const countNodesOnOpenPage = vi.fn(
  (..._args: unknown[]): number | null => 1,
);
vi.mock("./pending-node-rewrite", () => ({
  holdDiagramSession: () => () => {},
  countNodesOnOpenPage: (...args: unknown[]) => countNodesOnOpenPage(...args),
}));

const shouldQueueUploadsOffline = vi.fn(() => false);
vi.mock("./upload-interception", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upload-interception")>()),
  shouldQueueUploadsOffline: () => shouldQueueUploadsOffline(),
}));

const enqueueUpload = vi.fn(async (..._args: unknown[]) => true);
const deleteUploadRecord = vi.fn(async (..._args: unknown[]) => {});
const readUploadRecord = vi.fn(
  async (..._args: unknown[]) => undefined as unknown,
);
const preserveAsReplayOnly = vi.fn(async (..._args: unknown[]) => true);
vi.mock("./upload-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upload-outbox")>()),
  enqueueUpload: (...args: unknown[]) => enqueueUpload(...args),
  deleteUploadRecord: (...args: unknown[]) => deleteUploadRecord(...args),
  readUploadRecord: (...args: unknown[]) => readUploadRecord(...args),
  preserveAsReplayOnly: (...args: unknown[]) => preserveAsReplayOnly(...args),
  listUploadRecords: async () => [],
}));

const { publishDiagramOrQueue, publishedDiagramSrc, diagramDraftsUnreachable } =
  await import("./offline-uploads");

// Shapes matter: placeholders are v4 UUIDs, server ids uuid7.
const R = "0191aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
const N = "0191bbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb";
const P = "11111111-1111-4111-8111-111111111111";

const svgFile = () =>
  new File(["<svg/>"], "diagram.excalidraw.svg", { type: "image/svg+xml" });

const target = { pageId: "page-1" };

const serverAttachment = {
  id: N,
  fileName: "diagram.excalidraw.svg",
  fileSize: 6,
  mimeType: "image/svg+xml",
};

function queuedRecord(extra: Record<string, unknown>) {
  return {
    pageId: "page-1",
    kind: "excalidraw",
    nodeType: "excalidraw",
    mode: "create",
    status: "pending",
    fileName: "diagram.excalidraw.svg",
    ...extra,
  };
}

const excalidraw = (previousAttachmentId?: string, publishId = "publish-2") => ({
  type: "excalidraw" as const,
  previousAttachmentId,
  publishId,
});

beforeEach(() => {
  vi.clearAllMocks();
  isOfflineEditingEnabled.mockReturnValue(true);
  shouldQueueUploadsOffline.mockReturnValue(false);
  readUploadRecord.mockResolvedValue(undefined);
  countNodesOnOpenPage.mockReturnValue(1);
  preserveAsReplayOnly.mockResolvedValue(true);
  enqueueUpload.mockResolvedValue(true);
  uploadFile.mockResolvedValue(serverAttachment);
});

describe("publishDiagramOrQueue — switch off", () => {
  beforeEach(() => {
    isOfflineEditingEnabled.mockReturnValue(false);
    shouldQueueUploadsOffline.mockReturnValue(true);
  });

  it("a real id: exactly uploadFile, nothing read, written or queued", async () => {
    const file = svgFile();
    const options = excalidraw(R);

    const result = await publishDiagramOrQueue(file, target, options);

    expect(result).toBe(serverAttachment);
    expect(uploadFile).toHaveBeenCalledWith(file, target, options);
    expect(readUploadRecord).not.toHaveBeenCalled();
    expect(enqueueUpload).not.toHaveBeenCalled();
    expect(publishedDiagramSrc(result)).toBe(
      `/api/files/${N}/diagram.excalidraw.svg`,
    );
  });

  it("a placeholder with a record: read only, and the placeholder is not sent", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: P, previousAttachmentId: R }),
    );

    await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(uploadFile).toHaveBeenCalledWith(
      expect.anything(),
      target,
      excalidraw(R),
    );
    expect(enqueueUpload).not.toHaveBeenCalled();
    expect(deleteUploadRecord).not.toHaveBeenCalled();
  });

  it("a placeholder whose record is gone publishes as a new diagram", async () => {
    await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(uploadFile).toHaveBeenCalledWith(
      expect.anything(),
      target,
      excalidraw(undefined),
    );
  });
});

describe("publishDiagramOrQueue — never queued", () => {
  beforeEach(() => shouldQueueUploadsOffline.mockReturnValue(true));

  it("draw.io", async () => {
    const drawio = { ...excalidraw(R), type: "drawio" as const };
    await publishDiagramOrQueue(svgFile(), target, drawio);
    expect(uploadFile).toHaveBeenCalledWith(expect.anything(), target, drawio);
    expect(enqueueUpload).not.toHaveBeenCalled();
  });

  it("template diagrams", async () => {
    const template = { templateId: "template-1" };
    await publishDiagramOrQueue(svgFile(), template, excalidraw(R));
    expect(uploadFile).toHaveBeenCalledWith(
      expect.anything(),
      template,
      excalidraw(R),
    );
    expect(enqueueUpload).not.toHaveBeenCalled();
  });
});

describe("publishDiagramOrQueue — offline", () => {
  beforeEach(() => shouldQueueUploadsOffline.mockReturnValue(true));

  it("a new diagram gets a placeholder once, and a cache-busted src", async () => {
    const result = await publishDiagramOrQueue(
      svgFile(),
      target,
      excalidraw(undefined, "publish-1"),
    );

    expect(uploadFile).not.toHaveBeenCalled();
    expect(result.id.charAt(14)).toBe("4");
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: result.id,
        pageId: "page-1",
        kind: "excalidraw",
        nodeType: "excalidraw",
        previousAttachmentId: undefined,
        publishId: "publish-1",
      }),
    );
    expect(publishedDiagramSrc(result)).toMatch(
      new RegExp(`^/api/files/${result.id}/diagram\\.excalidraw\\.svg\\?t=\\d+$`),
    );
  });

  it("an existing diagram keeps its id: the record is keyed by it", async () => {
    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(R));

    expect(result.id).toBe(R);
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: R, previousAttachmentId: R }),
    );
    expect(publishedDiagramSrc(result)).toMatch(/\?t=\d+$/);
  });

  it("re-saving a pending diagram keeps its id and keeps the unsent blob as a replay-only copy", async () => {
    const pending = queuedRecord({ attachmentId: P, previousAttachmentId: R });
    readUploadRecord.mockResolvedValue(pending);

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(result.id).toBe(P);
    expect(preserveAsReplayOnly).toHaveBeenCalledWith(pending);
    expect(preserveAsReplayOnly.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueUpload.mock.invocationCallOrder[0],
    );
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: P,
        previousAttachmentId: R,
        publishId: "publish-2",
      }),
    );
    expect(deleteUploadRecord).not.toHaveBeenCalled();
  });

  it("a record uploaded but not yet rewritten continues from the uploaded version", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({
        attachmentId: R,
        previousAttachmentId: R,
        status: "uploaded",
        uploaded: { id: N, fileName: "d.svg", fileSize: 1, mimeType: "x" },
      }),
    );

    await publishDiagramOrQueue(svgFile(), target, excalidraw(R));

    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: R, previousAttachmentId: N }),
    );
    // Its bytes are already on the server: updated in place.
    expect(preserveAsReplayOnly).not.toHaveBeenCalled();
  });

  it("a legacy overwrite record continues from the id it is keyed by", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: R, mode: "overwrite" }),
    );

    await publishDiagramOrQueue(svgFile(), target, excalidraw(R));

    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: R, previousAttachmentId: R }),
    );
    // Its blob was never uploaded: kept, not overwritten.
    expect(preserveAsReplayOnly).toHaveBeenCalledOnce();
  });

  it("a record of another page is left alone: fresh placeholder, no predecessor", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({
        attachmentId: P,
        pageId: "page-2",
        previousAttachmentId: R,
      }),
    );

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(result.id).not.toBe(P);
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: result.id,
        previousAttachmentId: undefined,
      }),
    );
  });

  it("a copy of R elsewhere on the page: fresh placeholder, the copy's record untouched", async () => {
    countNodesOnOpenPage.mockReturnValue(2);
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: R, previousAttachmentId: R }),
    );

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(R));

    expect(countNodesOnOpenPage).toHaveBeenCalledWith("page-1", "excalidraw", R);
    expect(result.id).not.toBe(R);
    expect(enqueueUpload).toHaveBeenCalledTimes(1);
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: result.id, previousAttachmentId: R }),
    );
    expect(preserveAsReplayOnly).not.toHaveBeenCalled();
    expect(deleteUploadRecord).not.toHaveBeenCalled();
  });

  it("no trustworthy editor to count with: fresh placeholder", async () => {
    countNodesOnOpenPage.mockReturnValue(null);

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(R));

    expect(result.id).not.toBe(R);
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: result.id, previousAttachmentId: R }),
    );
  });

  it("if the unsent blob cannot be preserved, nothing is overwritten and the save throws", async () => {
    preserveAsReplayOnly.mockResolvedValue(false);
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: P, previousAttachmentId: R }),
    );

    await expect(
      publishDiagramOrQueue(svgFile(), target, excalidraw(P)),
    ).rejects.toThrow();
    expect(enqueueUpload).not.toHaveBeenCalled();
  });

  it("an outbox write failure throws so the modal stays open", async () => {
    enqueueUpload.mockResolvedValue(false);

    await expect(
      publishDiagramOrQueue(svgFile(), target, excalidraw(R)),
    ).rejects.toThrow();
  });
});

describe("publishDiagramOrQueue — online", () => {
  it("never sends a placeholder: uploads from its record's predecessor, deletes nothing", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: P, previousAttachmentId: R }),
    );

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(result).toBe(serverAttachment);
    expect(uploadFile).toHaveBeenCalledWith(
      expect.anything(),
      target,
      excalidraw(R),
    );
    expect(deleteUploadRecord).not.toHaveBeenCalled();
    expect(publishedDiagramSrc(result)).toBe(
      `/api/files/${N}/diagram.excalidraw.svg`,
    );
  });

  it("a server refusal rethrows and queues nothing", async () => {
    const refusal = Object.assign(new Error("Forbidden"), {
      response: { status: 403 },
    });
    uploadFile.mockRejectedValue(refusal);

    await expect(
      publishDiagramOrQueue(svgFile(), target, excalidraw(R)),
    ).rejects.toBe(refusal);
    expect(enqueueUpload).not.toHaveBeenCalled();
  });

  it("a transport failure reroutes into the queue keeping predecessor and publish id", async () => {
    readUploadRecord.mockResolvedValue(
      queuedRecord({ attachmentId: P, previousAttachmentId: R }),
    );
    uploadFile.mockImplementation(async () => {
      shouldQueueUploadsOffline.mockReturnValue(true);
      throw new Error("Network Error");
    });

    const result = await publishDiagramOrQueue(svgFile(), target, excalidraw(P));

    expect(result.id).toBe(P);
    expect(enqueueUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        attachmentId: P,
        previousAttachmentId: R,
        publishId: "publish-2",
      }),
    );
  });

  it("a transport failure under a still-reachable verdict rethrows", async () => {
    const failure = new Error("Network Error");
    uploadFile.mockRejectedValue(failure);

    await expect(
      publishDiagramOrQueue(svgFile(), target, excalidraw(R)),
    ).rejects.toBe(failure);
    expect(enqueueUpload).not.toHaveBeenCalled();
  });
});

describe("diagramDraftsUnreachable", () => {
  it("is true only for Excalidraw in a queueing session", () => {
    shouldQueueUploadsOffline.mockReturnValue(true);
    expect(diagramDraftsUnreachable("excalidraw")).toBe(true);
    expect(diagramDraftsUnreachable("drawio")).toBe(false);

    shouldQueueUploadsOffline.mockReturnValue(false);
    expect(diagramDraftsUnreachable("excalidraw")).toBe(false);
  });
});
