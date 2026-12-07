import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getSchema } from "@tiptap/core";
import { prosemirrorJSONToYDoc } from "@tiptap/y-tiptap";
import type { ReactElement, ReactNode } from "react";
import * as Y from "yjs";
import { mainExtensions } from "@/features/editor/extensions/extensions";

const h = vi.hoisted(() => ({
  show: vi.fn(),
  hide: vi.fn(),
  saveAs: vi.fn(),
}));

vi.mock("@/main.tsx", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return { queryClient: new QueryClient() };
});
vi.mock("@mantine/notifications", () => ({ notifications: { show: h.show, hide: h.hide } }));
vi.mock("file-saver", () => ({ saveAs: h.saveAs }));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(opts?.[name] ?? "")),
  }),
}));

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const { useRefusedEditsNotice, refusedEditsMarkdown, refusedEditsFileName } =
  await import("./refused-edits");

const schema = getSchema(mainExtensions);

function pageDoc(text: string) {
  return prosemirrorJSONToYDoc(schema, {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  }, "default");
}

function setText(ydoc: Y.Doc, text: string) {
  const replacement = pageDoc(text);
  const fragment = ydoc.getXmlFragment("default");
  ydoc.transact(() => fragment.delete(0, fragment.length));
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(replacement));
}

type FakeDoc = {
  ydoc: Y.Doc;
  cache: { hasPending: boolean };
  discardRejectedChanges: Mock<(forgetPage?: boolean) => boolean>;
};

// Mirrors upstream: the discard rolls the document back to server content.
function fakeLocalDoc(hasPending: boolean, result = true): FakeDoc {
  const ydoc = pageDoc("My offline paragraph");
  return {
    ydoc,
    cache: { hasPending },
    discardRejectedChanges: vi.fn((_forgetPage?: boolean) => {
      setText(ydoc, "Server paragraph");
      return result;
    }),
  };
}

let queryClient: QueryClient;

function mount(localDoc: FakeDoc | null) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ doc }: { doc: FakeDoc | null }) => useRefusedEditsNotice(doc, "page-1"),
    { wrapper, initialProps: { doc: localDoc } },
  );
}

function clickDownload(call = 0) {
  const { message } = h.show.mock.calls[call][0] as { message: ReactElement };
  const view = render(<MantineProvider>{message}</MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Download my version" }));
  view.unmount();
}

async function downloadedText(call = 0) {
  h.saveAs.mockClear();
  clickDownload(call);
  expect(h.saveAs).toHaveBeenCalledTimes(1);
  const [blob, name] = h.saveAs.mock.calls[0] as [Blob, string];
  const text = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });
  return { text, name };
}

beforeEach(() => {
  h.show.mockReset();
  h.hide.mockReset();
  h.saveAs.mockReset();
  queryClient = new QueryClient();
  queryClient.setQueryData(["pages", "slug-1"], {
    id: "page-1",
    title: "Trip notes",
  });
});

describe("useRefusedEditsNotice", () => {
  it.each([[undefined], [false], [true]])(
    "passes discardRejectedChanges(%s) through unchanged",
    (forgetPage) => {
      const localDoc = fakeLocalDoc(true, false);
      const { result } = mount(localDoc);
      const args = forgetPage === undefined ? [] : [forgetPage];
      expect(result.current!.discardRejectedChanges(...args)).toBe(false);
      expect(localDoc.discardRejectedChanges).toHaveBeenCalledTimes(1);
      expect(localDoc.discardRejectedChanges.mock.calls[0]).toEqual(args);
    },
  );

  it.each([[undefined], [false], [true]])(
    "offers the pre-discard document when pending edits are dropped (forgetPage %s)",
    async (forgetPage) => {
      const localDoc = fakeLocalDoc(true);
      const { result } = mount(localDoc);
      let returned: boolean | undefined;
      act(() => {
        returned =
          forgetPage === undefined
            ? result.current!.discardRejectedChanges()
            : result.current!.discardRejectedChanges(forgetPage);
      });
      expect(returned).toBe(true);
      expect(h.show).toHaveBeenCalledTimes(1);
      expect(h.show.mock.calls[0][0]).toMatchObject({
        id: "refused-edits-page-1",
        autoClose: false,
      });

      const { text, name } = await downloadedText();
      expect(text).toContain("# Trip notes");
      expect(text).toContain("My offline paragraph");
      expect(text).not.toContain("Server paragraph");
      expect(name).toBe("Trip notes.md");
    },
  );

  it("replaces an earlier notice so the latest snapshot is offered", async () => {
    const localDoc = fakeLocalDoc(true);
    const { result } = mount(localDoc);
    result.current!.discardRejectedChanges();
    setText(localDoc.ydoc, "Second offline paragraph");
    result.current!.discardRejectedChanges(true);

    expect(h.show).toHaveBeenCalledTimes(2);
    expect(h.hide).toHaveBeenCalledTimes(2);
    expect(h.hide).toHaveBeenLastCalledWith("refused-edits-page-1");
    expect(h.hide.mock.invocationCallOrder[1]).toBeLessThan(
      h.show.mock.invocationCallOrder[1],
    );
    const { text } = await downloadedText(1);
    expect(text).toContain("Second offline paragraph");
  });

  it("uses the last known title when the page query was cleared first", async () => {
    const localDoc = fakeLocalDoc(true);
    const { result, rerender } = mount(localDoc);
    queryClient.getQueryCache().find({ queryKey: ["pages", "slug-1"] })
      ?.setState({ status: "error", data: undefined });
    rerender({ doc: localDoc });
    result.current!.discardRejectedChanges(true);

    const { text, name } = await downloadedText();
    expect(name).toBe("Trip notes.md");
    expect(text).toContain("# Trip notes");
  });

  it("reports a failed download instead of throwing", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const localDoc = fakeLocalDoc(true);
    const { result } = mount(localDoc);
    result.current!.discardRejectedChanges();
    h.saveAs.mockImplementation(() => {
      throw new Error("conversion failed");
    });
    clickDownload();
    expect(h.show).toHaveBeenCalledTimes(2);
    expect(h.show.mock.calls[1][0]).toMatchObject({
      color: "red",
      message: "Could not prepare the download of your version.",
    });
    error.mockRestore();
  });

  it("shows nothing when no local edits were pending", () => {
    const localDoc = fakeLocalDoc(false);
    const { result } = mount(localDoc);
    expect(result.current!.discardRejectedChanges(true)).toBe(true);
    expect(localDoc.discardRejectedChanges).toHaveBeenCalledWith(true);
    expect(h.show).not.toHaveBeenCalled();
  });

  it("shows nothing when the discard did not happen", () => {
    const localDoc = fakeLocalDoc(true, false);
    const { result } = mount(localDoc);
    expect(result.current!.discardRejectedChanges()).toBe(false);
    expect(h.show).not.toHaveBeenCalled();
  });

  it("still returns the discard result if the notice fails", () => {
    h.show.mockImplementation(() => {
      throw new Error("no notifications");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const localDoc = fakeLocalDoc(true);
    const { result } = mount(localDoc);
    expect(result.current!.discardRejectedChanges()).toBe(true);
    error.mockRestore();
  });

  it("keeps identity across renders and passes null through", () => {
    const localDoc = fakeLocalDoc(true);
    const { result, rerender } = mount(localDoc);
    const first = result.current;
    rerender({ doc: localDoc });
    expect(result.current).toBe(first);
    expect(result.current!.ydoc).toBe(localDoc.ydoc);
    expect(result.current!.cache).toBe(localDoc.cache);
    rerender({ doc: null });
    expect(result.current).toBeNull();
  });

  it("registers the editor's cache for drafts background sync releases", async () => {
    const { resumeOpenPageDrafts } = await import("./open-page-registry");
    const localDoc = fakeLocalDoc(false);
    const resumeDrafts = vi.fn(async () => {});
    Object.assign(localDoc.cache, { resumeDrafts });
    const { unmount } = mount(localDoc);

    await resumeOpenPageDrafts("page-1");
    expect(resumeDrafts).toHaveBeenCalledOnce();

    unmount();
    await resumeOpenPageDrafts("page-1");
    expect(resumeDrafts).toHaveBeenCalledOnce();
  });
});

describe("refused edits export", () => {
  it("renders the snapshot as Markdown", () => {
    const text = refusedEditsMarkdown(
      Y.encodeStateAsUpdate(pageDoc("Hello world")),
      "",
    );
    expect(text.trim()).toBe("Hello world");
  });

  it("builds a safe file name, falling back to the page id", () => {
    expect(refusedEditsFileName('a/b: "c"', "page-1")).toBe("a b c.md");
    expect(refusedEditsFileName("  ", "page-1")).toBe("page-1.md");
  });
});
