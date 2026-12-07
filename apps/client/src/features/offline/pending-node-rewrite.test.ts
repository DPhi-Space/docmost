import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultStore } from "jotai";
import type { Editor } from "@tiptap/core";
import { pageEditorBindingAtom } from "@/features/editor/atoms/editor-atoms";
import { claimOpenPage, resetOpenPageForTests } from "./open-page-registry";
import { readDirtyPages } from "./dirty-pages";
import { journalHasDrafts } from "./draft-journals";
import { listUploadRecords } from "./upload-outbox";
import {
  attemptPendingRewrite,
  countNodesOnOpenPage,
  holdDiagramSession,
  isInitialEmptyDoc,
  rewritePendingNode,
  settleDeferredRewrites,
  startPendingRewriteWatcher,
  REWRITE_ATTEMPT_DELAYS_MS,
  type RewriteEditor,
} from "./pending-node-rewrite";
import type { UploadOutboxRecord } from "./upload-outbox";

vi.mock("./data-ownership", () => ({
  getSettledUserId: () => "user-1",
  offlineDataIsOurs: () => true,
}));
vi.mock("./dirty-pages", () => ({
  readDirtyPages: vi.fn(async () => ({ readable: true, records: [] })),
}));
vi.mock("./draft-journals", () => ({
  draftJournalName: (pageId: string, userId: string) =>
    `page.${pageId}.user.${userId}`,
  journalHasDrafts: vi.fn(async () => false),
}));
const switchOn = vi.fn(() => true);
vi.mock("./offline-editing-settings", () => ({
  isOfflineEditingEnabled: () => switchOn(),
}));
vi.mock("./upload-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upload-outbox")>()),
  listUploadRecords: vi.fn(async () => []),
}));

function record(extra: Partial<UploadOutboxRecord> = {}): UploadOutboxRecord {
  return {
    attachmentId: "placeholder-id",
    pageId: "page-1",
    kind: "media",
    nodeType: "image",
    mode: "create",
    blob: new Blob(["x"]),
    fileName: "a.png",
    mimeType: "image/png",
    createdAt: 1,
    updatedAt: 1,
    status: "uploaded",
    uploaded: {
      id: "server-id",
      fileName: "a.png",
      fileSize: 1,
      mimeType: "image/png",
    },
    ...extra,
  };
}

interface FakeNode {
  type: { name: string };
  attrs: Record<string, unknown>;
}

/** A minimal editor whose command sees a doc of flat nodes. */
function fakeEditor(nodes: FakeNode[]): RewriteEditor & {
  markups: Array<{ pos: number; attrs: Record<string, unknown> }>;
} {
  const markups: Array<{ pos: number; attrs: Record<string, unknown> }> = [];
  return {
    isDestroyed: false,
    isEditable: true,
    storage: { pageId: "page-1" },
    state: {
      doc: {
        childCount: nodes.length,
        firstChild: null,
      },
    },
    commands: {
      command(fn) {
        return fn({
          tr: {
            doc: {
              descendants(visitor) {
                nodes.forEach((node, index) => visitor(node, index * 2));
              },
            },
            setNodeMarkup(pos, _type, attrs) {
              markups.push({ pos, attrs });
              return undefined;
            },
          },
        });
      },
    },
    markups,
  };
}

describe("isInitialEmptyDoc", () => {
  it("reads one empty text block as not-yet-loaded", () => {
    expect(
      isInitialEmptyDoc({
        childCount: 1,
        firstChild: { isTextblock: true, content: { size: 0 } },
      }),
    ).toBe(true);
    expect(isInitialEmptyDoc({ childCount: 0, firstChild: null })).toBe(true);
  });

  it("reads a media-only page as loaded — its child is not a text block", () => {
    expect(
      isInitialEmptyDoc({
        childCount: 1,
        firstChild: { isTextblock: false, content: { size: 0 } },
      }),
    ).toBe(false);
  });

  it("reads any real content as loaded", () => {
    expect(
      isInitialEmptyDoc({
        childCount: 1,
        firstChild: { isTextblock: true, content: { size: 3 } },
      }),
    ).toBe(false);
    expect(
      isInitialEmptyDoc({
        childCount: 2,
        firstChild: { isTextblock: true, content: { size: 0 } },
      }),
    ).toBe(false);
  });
});

describe("rewritePendingNode", () => {
  it("rewrites every node carrying the placeholder id, merging over its attrs", () => {
    const editor = fakeEditor([
      {
        type: { name: "image" },
        attrs: { attachmentId: "placeholder-id", width: 300, align: "center" },
      },
      { type: { name: "image" }, attrs: { attachmentId: "other" } },
      // A copied duplicate of the pending node.
      {
        type: { name: "image" },
        attrs: { attachmentId: "placeholder-id", width: 120 },
      },
    ]);

    const outcome = rewritePendingNode(editor, record());

    expect(outcome).toBe("rewritten");
    expect(editor.markups).toHaveLength(2);
    // Descending order so earlier rewrites cannot shift later positions.
    expect(editor.markups.map((m) => m.pos)).toEqual([4, 0]);
    expect(editor.markups[1].attrs).toMatchObject({
      attachmentId: "server-id",
      src: "/api/files/server-id/a.png",
      width: 300,
      align: "center",
    });
  });

  it("never introduces src onto an excalidraw node that has none", () => {
    // A src-less excalidraw node is the "double-click to edit" card produced
    // by the modal's autosave (updateSrc=false). Adding src would flip it into
    // the image view and recreate the node view — tearing down the modal if
    // the user is drawing in it. The id is rewritten; src stays absent.
    const editor = fakeEditor([
      {
        type: { name: "excalidraw" },
        attrs: { attachmentId: "placeholder-id", src: null },
      },
    ]);

    const outcome = rewritePendingNode(
      editor,
      record({ nodeType: "excalidraw", kind: "excalidraw" }),
    );

    expect(outcome).toBe("rewritten");
    expect(editor.markups[0].attrs.attachmentId).toBe("server-id");
    expect(editor.markups[0].attrs).not.toHaveProperty("src");
  });

  it("still rewrites src on an excalidraw node that already has one", () => {
    const editor = fakeEditor([
      {
        type: { name: "excalidraw" },
        attrs: { attachmentId: "placeholder-id", src: "/api/files/placeholder-id/d.svg?t=1" },
      },
    ]);

    rewritePendingNode(
      editor,
      record({ nodeType: "excalidraw", kind: "excalidraw" }),
    );

    expect(editor.markups[0].attrs.src).toContain("/api/files/server-id/");
  });

  it("only touches nodes of the record's type", () => {
    const editor = fakeEditor([
      { type: { name: "video" }, attrs: { attachmentId: "placeholder-id" } },
    ]);

    expect(rewritePendingNode(editor, record())).toBe("node-gone");
    expect(editor.markups).toHaveLength(0);
  });

  it("reports node-gone when nothing references the record", () => {
    const editor = fakeEditor([]);
    expect(rewritePendingNode(editor, record())).toBe("node-gone");
  });

  it("reports unavailable when the editor throws", () => {
    const editor = fakeEditor([]);
    editor.commands.command = () => {
      throw new Error("editor destroyed mid-call");
    };
    expect(rewritePendingNode(editor, record())).toBe("unavailable");
  });

  it("reports unavailable for a record with no uploaded attachment", () => {
    const editor = fakeEditor([]);
    expect(
      rewritePendingNode(editor, record({ uploaded: undefined })),
    ).toBe("unavailable");
  });
});

describe("settleDeferredRewrites", () => {
  it("deletes records whose rewrite landed or whose node is gone, keeps the rest", async () => {
    const deleted: string[] = [];
    const outcomes: Record<string, "rewritten" | "node-gone" | "unavailable"> = {
      a: "rewritten",
      b: "node-gone",
      c: "unavailable",
    };

    const settled = await settleDeferredRewrites({
      listUploadRecords: async () => [
        record({ attachmentId: "a" }),
        record({ attachmentId: "b" }),
        record({ attachmentId: "c" }),
        // Still pending: not awaiting a rewrite at all.
        record({ attachmentId: "d", status: "pending", uploaded: undefined }),
      ],
      deleteSettledUpload: async (r) => void deleted.push(r.attachmentId),
      attempt: async (r) => outcomes[r.attachmentId],
      isOurs: () => true,
    });

    expect(settled).toBe(2);
    expect(deleted.sort()).toEqual(["a", "b"]);
  });

  it("does nothing until the offline data is known to be this user's", async () => {
    const list = vi.fn(async () => [record({ attachmentId: "a" })]);
    const attempt = vi.fn(async () => "rewritten" as const);

    const settled = await settleDeferredRewrites({
      listUploadRecords: list,
      attempt,
      isOurs: () => false,
    });

    expect(settled).toBe(0);
    expect(list).not.toHaveBeenCalled();
    expect(attempt).not.toHaveBeenCalled();
  });
});

describe("startPendingRewriteWatcher", () => {
  let listeners: Array<(pageId: string | null) => void>;
  let timers: Array<{ fn: () => void; ms: number }>;

  beforeEach(() => {
    listeners = [];
    timers = [];
  });

  const subscribe = (listener: (pageId: string | null) => void) => {
    listeners.push(listener);
    return () => {};
  };

  it("schedules spaced attempts when a page opens", () => {
    const settle = vi.fn(async () => 0);
    startPendingRewriteWatcher({
      subscribe,
      settle,
      setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.length,
      clearTimer: () => {},
    });

    listeners[0]("page-1");

    expect(timers.map((t) => t.ms)).toEqual(REWRITE_ATTEMPT_DELAYS_MS);
    timers[0].fn();
    expect(settle).toHaveBeenCalledOnce();
  });

  it("cancels scheduled attempts when the page closes", () => {
    const cleared: number[] = [];
    startPendingRewriteWatcher({
      subscribe,
      settle: async () => 0,
      setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.length,
      clearTimer: (handle) => void cleared.push(handle),
    });

    listeners[0]("page-1");
    listeners[0](null);

    expect(cleared).toHaveLength(REWRITE_ATTEMPT_DELAYS_MS.length);
  });

  it("stops listening and cancels timers on teardown", () => {
    const cleared: number[] = [];
    let unsubscribed = false;
    const stop = startPendingRewriteWatcher({
      subscribe: (listener) => {
        listeners.push(listener);
        return () => {
          unsubscribed = true;
        };
      },
      settle: async () => 0,
      setTimer: (fn, ms) => timers.push({ fn, ms }) && timers.length,
      clearTimer: (handle) => void cleared.push(handle),
    });

    listeners[0]("page-1");
    stop();

    expect(unsubscribed).toBe(true);
    expect(cleared).toHaveLength(REWRITE_ATTEMPT_DELAYS_MS.length);
  });
});

describe("attemptPendingRewrite", () => {
  const noDrafts = async () => false;

  function bind(editor: RewriteEditor) {
    claimOpenPage("page-1");
    getDefaultStore().set(pageEditorBindingAtom, {
      pageId: "page-1",
      editor: editor as unknown as Editor,
      editable: editor.isEditable,
    });
  }

  beforeEach(() => {
    resetOpenPageForTests();
    getDefaultStore().set(pageEditorBindingAtom, null);
    vi.mocked(readDirtyPages)
      .mockReset()
      .mockResolvedValue({ readable: true, records: [] });
    vi.mocked(journalHasDrafts).mockReset().mockResolvedValue(false);
  });

  it("is unavailable without a trustworthy editor for the page", async () => {
    getDefaultStore().set(pageEditorBindingAtom, {
      pageId: "page-1",
      editor: fakeEditor([]) as unknown as Editor,
      editable: true,
    });
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("unavailable");
  });

  it("rewrites through the open page's editor", async () => {
    const editor = fakeEditor([
      { type: { name: "image" }, attrs: { attachmentId: "placeholder-id" } },
    ]);
    bind(editor);
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("rewritten");
    expect(editor.markups).toHaveLength(1);
  });

  it("believes node-gone from an editable editor whose journal holds no drafts, and logs it", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    bind(fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]));
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("node-gone");
    expect(info).toHaveBeenCalledWith(expect.stringContaining("placeholder-id"));
    info.mockRestore();
  });

  it("does nothing in a read-only editor: no node-gone, and no rewrite that would not persist", async () => {
    bind({
      ...fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]),
      isEditable: false,
    });
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("unavailable");

    const withNode = fakeEditor([
      { type: { name: "image" }, attrs: { attachmentId: "placeholder-id" } },
    ]);
    bind({ ...withNode, isEditable: false });
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("unavailable");
    expect(withNode.markups).toHaveLength(0);
  });

  it("reads the journal before inspecting the document", async () => {
    const order: string[] = [];
    const editor = fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]);
    const command = editor.commands.command;
    editor.commands.command = (fn) => {
      order.push("document");
      return command(fn);
    };
    bind(editor);
    await attemptPendingRewrite(record(), async () => {
      order.push("journal");
      return false;
    });
    expect(order).toEqual(["journal", "document"]);
  });

  it.each([
    ["the page has a v0.97 dirty-registry entry", { readable: true, records: [{ pageId: "page-1" }] }, false],
    ["the dirty registry is unreadable", { readable: false }, false],
    ["the journal holds drafts", { readable: true, records: [] }, true],
  ])("refuses node-gone when %s", async (_label, dirty, journal) => {
    vi.mocked(readDirtyPages).mockResolvedValue(dirty as never);
    vi.mocked(journalHasDrafts).mockResolvedValue(journal);
    bind(fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]));
    expect(await attemptPendingRewrite(record())).toBe("unavailable");
  });

  it("checks the user's own journal and believes node-gone when nothing is unconfirmed", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    bind(fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]));
    expect(await attemptPendingRewrite(record())).toBe("node-gone");
    expect(journalHasDrafts).toHaveBeenCalledWith("page.page-1.user.user-1");
  });

  it("refuses node-gone while the page's journal holds unconfirmed drafts", async () => {
    bind(fakeEditor([{ type: { name: "paragraph" }, attrs: {} }]));
    const hasDrafts = vi.fn(async () => true);
    expect(await attemptPendingRewrite(record(), hasDrafts)).toBe("unavailable");
    expect(hasDrafts).toHaveBeenCalledWith("page-1");
  });

  it("does not touch a diagram whose modal is open, until it closes", async () => {
    const editor = fakeEditor([
      { type: { name: "image" }, attrs: { attachmentId: "placeholder-id" } },
    ]);
    bind(editor);
    const release = holdDiagramSession("placeholder-id");
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("unavailable");
    expect(editor.markups).toHaveLength(0);
    release();
    expect(await attemptPendingRewrite(record(), noDrafts)).toBe("rewritten");
  });
});

describe("countNodesOnOpenPage", () => {
  beforeEach(() => {
    resetOpenPageForTests();
    getDefaultStore().set(pageEditorBindingAtom, null);
  });

  it("counts same-page copies; null without a trustworthy editor", () => {
    const nodes = [
      { type: { name: "excalidraw" }, attrs: { attachmentId: "real-id" } },
      { type: { name: "paragraph" }, attrs: {} },
      { type: { name: "excalidraw" }, attrs: { attachmentId: "real-id" } },
    ];
    const editor = {
      ...fakeEditor(nodes),
      state: {
        doc: {
          childCount: 3,
          firstChild: null,
          descendants: (visit: (node: FakeNode) => void) => nodes.forEach(visit),
        },
      },
    };
    getDefaultStore().set(pageEditorBindingAtom, {
      pageId: "page-1",
      editor: editor as unknown as Editor,
      editable: true,
    });
    expect(countNodesOnOpenPage("page-1", "excalidraw", "real-id")).toBeNull();

    claimOpenPage("page-1");
    expect(countNodesOnOpenPage("page-1", "excalidraw", "real-id")).toBe(2);
    expect(countNodesOnOpenPage("page-1", "excalidraw", "other")).toBe(0);
  });
});

describe("same-page copies", () => {
  it("the rewrite of a placeholder moves only the block that carries it", () => {
    const editor = fakeEditor([
      { type: { name: "excalidraw" }, attrs: { attachmentId: "real-id", src: "/a" } },
      { type: { name: "excalidraw" }, attrs: { attachmentId: "placeholder-id", src: "/b" } },
    ]);
    rewritePendingNode(
      editor,
      record({ kind: "excalidraw", nodeType: "excalidraw" }),
    );
    expect(editor.markups.map((m) => m.pos)).toEqual([2]);
  });
});

describe("holdDiagramSession release", () => {
  it("settles deferred rewrites with the switch on, and not with it off", async () => {
    vi.mocked(listUploadRecords).mockClear();
    switchOn.mockReturnValue(false);
    holdDiagramSession("a")();
    await Promise.resolve();
    expect(listUploadRecords).not.toHaveBeenCalled();

    switchOn.mockReturnValue(true);
    holdDiagramSession("a")();
    await Promise.resolve();
    expect(listUploadRecords).toHaveBeenCalledOnce();
  });
});
