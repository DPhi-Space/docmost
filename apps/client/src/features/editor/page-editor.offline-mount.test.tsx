import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

const h = vi.hoisted(() => ({
  mountOffline: false,
  room: vi.fn(),
  notice: vi.fn(),
}));

vi.mock("@/features/offline/offline-editing", () => ({
  isCollabTokenExpired: () => false,
  useMountCollabRoomOffline: () => h.mountOffline,
  useRefusedEditsNotice: (doc: object, pageId: string) => {
    h.notice(doc, pageId);
    return { ...doc, ydoc: wrappedYdoc };
  },
}));
vi.mock("@hocuspocus/provider-react", () => ({
  HocuspocusProviderWebsocketComponent: ({ children }: { children: unknown }) =>
    children,
  HocuspocusRoom: (props: { token?: string }) => {
    h.room(props);
    return null;
  },
  useHocuspocusEvent: () => {},
  useHocuspocusProvider: () => ({}),
}));
vi.mock("@/features/auth/queries/auth-query.tsx", () => ({
  useCollabToken: () => ({ data: undefined, refetch: vi.fn() }),
}));
vi.mock("@/features/user/hooks/use-current-user", () => ({
  default: () => ({ data: { user: { id: "user-1" } } }),
}));
const wrappedYdoc = new Y.Doc();
const localDoc = {
  ydoc: new Y.Doc(),
  hasCachedDocument: true,
  cache: undefined,
  discardRejectedChanges: () => false,
};
vi.mock("./hooks/use-page-ydoc", () => ({ usePageYdoc: () => localDoc }));
vi.mock("@/ee/page-verification/hooks/use-page-edit-mode", () => ({
  usePageEditMode: () => ({
    editMode: "edit",
    isCheckingLock: false,
    isLocked: false,
  }),
  usePageSyncPermission: () => ({}),
}));
vi.mock("@/features/editor/collab-socket", () => ({
  acquireCollabSocket: vi.fn(),
  getCollabSocket: () => ({}),
  releaseCollabSocket: vi.fn(),
}));
vi.mock("@/main.tsx", () => ({ queryClient: {} }));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (text: string) => text }),
}));
vi.mock("@/features/editor/extensions/extensions", async () => {
  const { Node } = await import("@tiptap/core");
  return {
    mainExtensions: [
      Node.create({ name: "doc", topNode: true, content: "block+" }),
      Node.create({
        name: "paragraph",
        group: "block",
        content: "inline*",
        parseHTML: () => [{ tag: "p" }],
        renderHTML: () => ["p", 0],
      }),
      Node.create({ name: "text", group: "inline" }),
    ],
    collabExtensions: () => [],
  };
});

import PageEditor from "./page-editor";

function renderEditor() {
  return render(
    <MemoryRouter>
      <PageEditor
        pageId="page-1"
        editable
        content={{ type: "doc", content: [{ type: "paragraph" }] }}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  h.room.mockClear();
  h.notice.mockClear();
});

describe("PageEditor without a collab token", () => {
  it("mounts the room tokenless when the offline gate allows", () => {
    h.mountOffline = true;

    renderEditor();

    expect(h.room).toHaveBeenCalled();
    expect(h.room.mock.lastCall?.[0]).toHaveProperty("token", undefined);
  });

  it("hands the page ydoc through the refused-edits notice", () => {
    h.mountOffline = true;

    renderEditor();

    expect(h.notice).toHaveBeenCalledWith(localDoc, "page-1");
    expect(h.room.mock.lastCall?.[0]).toHaveProperty("document", wrappedYdoc);
  });

  it("does not mount the room when the offline gate denies", () => {
    h.mountOffline = false;

    renderEditor();

    expect(h.room).not.toHaveBeenCalled();
  });
});
