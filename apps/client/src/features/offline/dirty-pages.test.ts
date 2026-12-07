import { beforeEach, describe, expect, it } from "vitest";
import {
  blockedPages,
  clearDirtyPage,
  clearDirtyPages,
  listDirtyPages,
  markDirtyPageBlocked,
  resyncCandidates,
  selectPagesToResync,
  type DirtyPageBackend,
  type DirtyPageRecord,
} from "./dirty-pages";

function memoryBackend(): DirtyPageBackend & { map: Map<string, DirtyPageRecord> } {
  const map = new Map<string, DirtyPageRecord>();
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => void map.set(key, value),
    del: async (key) => void map.delete(key),
    entries: async () => [...map.entries()],
    clear: async () => map.clear(),
  };
}

function failingBackend(): DirtyPageBackend {
  const boom = async () => {
    throw new Error("quota");
  };
  return {
    get: boom as DirtyPageBackend["get"],
    set: boom as DirtyPageBackend["set"],
    del: boom,
    entries: boom as DirtyPageBackend["entries"],
    clear: boom,
  };
}

describe("markDirtyPageBlocked", () => {
  it("creates a journal-backed entry for a page refused on its first push", async () => {
    const backend = memoryBackend();

    await markDirtyPageBlocked("page-1", "no-access", { title: "Notes" }, backend, 42);

    expect(backend.map.get("page-1")).toEqual({
      pageId: "page-1",
      dirtySince: 42,
      updatedAt: 42,
      journal: true,
      blocked: { reason: "no-access", at: 42 },
      link: { title: "Notes" },
    });
  });

  it("keeps a legacy entry legacy, its age and a link it already had", async () => {
    const backend = memoryBackend();
    backend.map.set("page-1", {
      pageId: "page-1",
      dirtySince: 1,
      updatedAt: 1,
      link: { slugId: "abc" },
    });

    await markDirtyPageBlocked("page-1", "not-accepted", undefined, backend, 9);

    expect(backend.map.get("page-1")).toEqual({
      pageId: "page-1",
      dirtySince: 1,
      updatedAt: 9,
      link: { slugId: "abc" },
      blocked: { reason: "not-accepted", at: 9 },
    });
  });

  it("never throws when the store is unusable", async () => {
    await expect(
      markDirtyPageBlocked("page-1", "no-access", undefined, failingBackend()),
    ).resolves.toBeUndefined();
  });
});

describe("resyncCandidates", () => {
  const legacy: DirtyPageRecord = { pageId: "old", dirtySince: 1, updatedAt: 1 };
  const refused: DirtyPageRecord = {
    pageId: "refused",
    dirtySince: 2,
    updatedAt: 2,
    journal: true,
    blocked: { reason: "not-accepted", at: 2 },
  };

  it("adds every page whose journal holds drafts", () => {
    expect(resyncCandidates([], ["a"], 5)).toEqual({
      pages: [{ pageId: "a", dirtySince: 5, updatedAt: 5, journal: true }],
      stale: [],
    });
  });

  it("keeps a blocked mark for a page that still holds drafts, once", () => {
    const { pages, stale } = resyncCandidates([refused], ["refused"], 5);

    expect(pages).toEqual([refused]);
    expect(stale).toEqual([]);
  });

  it("drops a journal-backed mark whose drafts are gone, but never a legacy entry", () => {
    const { pages, stale } = resyncCandidates([legacy, refused], [], 5);

    expect(stale).toEqual(["refused"]);
    expect(pages).toEqual([legacy]);
  });

  it("drops nothing when the journals could not be listed", () => {
    expect(resyncCandidates([legacy, refused], null, 5)).toEqual({
      pages: [legacy, refused],
      stale: [],
    });
  });
});

describe("listDirtyPages", () => {
  it("answers with an empty list rather than throwing", async () => {
    await expect(listDirtyPages(failingBackend())).resolves.toEqual([]);
  });

  it("drops records that are not shaped like a dirty page", async () => {
    const backend = memoryBackend();
    await markDirtyPageBlocked("page-1", "no-access", undefined, backend, 1);
    backend.map.set("junk", { nope: true } as unknown as DirtyPageRecord);

    expect(await listDirtyPages(backend)).toHaveLength(1);
  });
});

describe("clearDirtyPage / clearDirtyPages", () => {
  it("removes one entry and then all of them", async () => {
    const backend = memoryBackend();
    await markDirtyPageBlocked("a", "no-access", undefined, backend, 1);
    await markDirtyPageBlocked("b", "no-access", undefined, backend, 2);

    await clearDirtyPage("a", backend);
    expect(backend.map.size).toBe(1);

    await clearDirtyPages(backend);
    expect(backend.map.size).toBe(0);
  });

  it("never throws when the store is unusable", async () => {
    await expect(clearDirtyPage("a", failingBackend())).resolves.toBeUndefined();
    await expect(clearDirtyPages(failingBackend())).resolves.toBeUndefined();
  });
});

describe("selectPagesToResync", () => {
  const record = (
    pageId: string,
    dirtySince: number,
    blocked?: DirtyPageRecord["blocked"],
  ): DirtyPageRecord => ({ pageId, dirtySince, updatedAt: dirtySince, blocked });

  const all = [
    record("c", 30),
    record("a", 10),
    record("locked", 20, { reason: "not-accepted", at: 25 }),
  ];

  it("never returns the page the editor currently owns", () => {
    // The one rule that keeps two providers off the same `documentName`.
    const selected = selectPagesToResync(all, {
      openPageId: "a",
      includeBlocked: true,
    });

    expect(selected.map((r) => r.pageId)).toEqual(["locked", "c"]);
  });

  it("orders by the age of the oldest unpushed edit", () => {
    const selected = selectPagesToResync(all, {
      openPageId: null,
      includeBlocked: true,
    });

    expect(selected.map((r) => r.pageId)).toEqual(["a", "locked", "c"]);
  });

  it("excludes blocked entries from a periodic pass without removing them", () => {
    const selected = selectPagesToResync(all, {
      openPageId: null,
      includeBlocked: false,
    });

    expect(selected.map((r) => r.pageId)).toEqual(["a", "c"]);
    expect(all).toHaveLength(3);
  });

  it("is empty rather than undefined for an empty registry", () => {
    expect(
      selectPagesToResync([], { openPageId: null, includeBlocked: true }),
    ).toEqual([]);
  });
});

describe("blockedPages", () => {
  it("selects only marked entries, oldest first", () => {
    const records: DirtyPageRecord[] = [
      { pageId: "b", dirtySince: 20, updatedAt: 20, blocked: { reason: "no-access", at: 21 } },
      { pageId: "clean", dirtySince: 5, updatedAt: 5 },
      { pageId: "a", dirtySince: 10, updatedAt: 10, blocked: { reason: "not-accepted", at: 11 } },
    ];

    expect(blockedPages(records).map((r) => r.pageId)).toEqual(["a", "b"]);
  });
});
