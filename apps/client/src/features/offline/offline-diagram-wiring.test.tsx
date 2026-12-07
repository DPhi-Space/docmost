/**
 * Upstream's real `useDiagramDraft`, driven through the offline seam: the
 * call-site lines in `use-diagram-draft.tsx` are a few identifiers each, which
 * is exactly what a "take theirs" rebase resolution drops without a conflict.
 */

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { uploadFile } from "@/features/page/services/page-service";
import { writeDiagramDraft } from "@/features/attachments/services/diagram-service";
import { useDiagramDraft } from "@/features/editor/components/common/use-diagram-draft";
import { enqueueUpload } from "./upload-outbox";

vi.mock("@/features/page/services/page-service", () => ({
  uploadFile: vi.fn(),
}));
vi.mock("@/features/attachments/services/diagram-service", () => ({
  writeDiagramDraft: vi.fn(async () => "checkpoint"),
  discardDiagramDraft: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/components/common/diagram-save-error", () => ({
  notifyDiagramSaveError: vi.fn(),
}));
vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));
vi.mock("@mantine/notifications", () => ({
  notifications: { show: vi.fn() },
}));
vi.mock("./dirty-page-link", () => ({ resolveDirtyPageLink: () => undefined }));
vi.mock("./upload-replay", () => ({ publishUploadState: vi.fn() }));
const release = vi.fn();
const holdDiagramSession = vi.fn((_id: string) => release);
vi.mock("./pending-node-rewrite", () => ({
  holdDiagramSession: (id: string) => holdDiagramSession(id),
  countNodesOnOpenPage: () => 1,
}));
vi.mock("./offline-editing-settings", () => ({
  isOfflineEditingEnabled: () => true,
}));
vi.mock("./upload-interception", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upload-interception")>()),
  shouldQueueUploadsOffline: () => true,
}));
vi.mock("./upload-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upload-outbox")>()),
  enqueueUpload: vi.fn(async () => true),
  readUploadRecord: async () => undefined,
  listUploadRecords: async () => [],
}));

const R = "0191aaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa";

function setup() {
  const session = {
    draft: {
      pageId: "page-1",
      draftId: "draft-1",
      type: "excalidraw" as const,
    },
    fileName: "Sketch.excalidraw.svg",
    previousAttachmentId: R,
    draftBaseAttachmentId: R,
    initial: null,
    recovered: false,
    zoom: null,
    update: vi.fn(),
  };
  const close = vi.fn();
  const { result, unmount } = renderHook(() =>
    useDiagramDraft({ session, onClose: close }),
  );
  return { session, close, result, unmount };
}

beforeEach(() => vi.clearAllMocks());

it("offline: autosave does not try the server-side draft", async () => {
  const { result } = setup();
  act(() => {
    result.current.markChanged();
    result.current.autosave(() => "<svg/>");
  });
  await waitFor(() => expect(result.current.isSaving).toBe(false));
  expect(writeDiagramDraft).not.toHaveBeenCalled();
});

it("holds off rewrites of the diagram while its modal is mounted", () => {
  const { unmount } = setup();
  expect(holdDiagramSession).toHaveBeenCalledWith(R);
  expect(release).not.toHaveBeenCalled();
  unmount();
  expect(release).toHaveBeenCalledOnce();
});

it("offline: Save & Exit queues under the node's own id and busts the preview", async () => {
  const { session, close, result } = setup();
  act(() => {
    result.current.markChanged();
    result.current.publish(() => "<svg/>");
  });
  await waitFor(() => expect(close).toHaveBeenCalledOnce());

  expect(uploadFile).not.toHaveBeenCalled();
  const queued = vi.mocked(enqueueUpload).mock.calls[0][0];
  expect(queued).toMatchObject({
    attachmentId: R,
    pageId: "page-1",
    previousAttachmentId: R,
    fileName: "Sketch.excalidraw.svg",
  });
  expect(session.update).toHaveBeenLastCalledWith(
    expect.objectContaining({
      attachmentId: R,
      src: expect.stringMatching(
        new RegExp(`^/api/files/${R}/Sketch\\.excalidraw\\.svg\\?t=\\d+$`),
      ),
      draftId: "draft-1",
    }),
  );
});
