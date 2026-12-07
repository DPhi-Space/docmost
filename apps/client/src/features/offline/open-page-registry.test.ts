import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimOpenPage,
  getOpenPage,
  registerOpenPageDrafts,
  releaseOpenPage,
  resetOpenPageForTests,
  resumeOpenPageDrafts,
  subscribeOpenPage,
} from "./open-page-registry";

describe("open page registry", () => {
  beforeEach(resetOpenPageForTests);

  it("starts with no document claimed", () => {
    expect(getOpenPage()).toBeNull();
  });

  it("reports the document the editor has taken", () => {
    claimOpenPage("page-1");

    expect(getOpenPage()).toBe("page-1");
  });

  it("lets the editor take a new document without releasing the old one first", () => {
    claimOpenPage("page-1");
    claimOpenPage("page-2");

    expect(getOpenPage()).toBe("page-2");
  });

  it("does not let a late release clear a claim that has moved on", () => {
    // `PageEditor` is not remounted across navigation: page-2's effect can run
    // before page-1's cleanup, and an unconditional clear would then leave the
    // page actually on screen unclaimed — and resyncable.
    claimOpenPage("page-1");
    claimOpenPage("page-2");

    releaseOpenPage("page-1");

    expect(getOpenPage()).toBe("page-2");
  });

  it("releases the document when the editor unmounts", () => {
    claimOpenPage("page-1");

    releaseOpenPage("page-1");

    expect(getOpenPage()).toBeNull();
  });

  it("notifies subscribers on every change of claim, with the new value", () => {
    const seen: Array<string | null> = [];
    subscribeOpenPage((pageId) => seen.push(pageId));

    claimOpenPage("page-1");
    claimOpenPage("page-2");
    releaseOpenPage("page-2");

    expect(seen).toEqual(["page-1", "page-2", null]);
  });

  it("does not notify on a redundant claim or a stale release", () => {
    const seen: Array<string | null> = [];
    claimOpenPage("page-1");
    subscribeOpenPage((pageId) => seen.push(pageId));

    claimOpenPage("page-1");
    releaseOpenPage("page-0");

    expect(seen).toEqual([]);
  });

  it("stops notifying after unsubscribe", () => {
    const seen: Array<string | null> = [];
    const unsubscribe = subscribeOpenPage((pageId) => seen.push(pageId));
    unsubscribe();

    claimOpenPage("page-1");

    expect(seen).toEqual([]);
  });
});

describe("open page drafts", () => {
  beforeEach(resetOpenPageForTests);

  it("resumes only the cache registered for that page", async () => {
    const one = { resumeDrafts: vi.fn(async () => {}) };
    const two = { resumeDrafts: vi.fn(async () => {}) };
    registerOpenPageDrafts("page-1", one);
    registerOpenPageDrafts("page-2", two);

    await resumeOpenPageDrafts("page-1");

    expect(one.resumeDrafts).toHaveBeenCalledOnce();
    expect(two.resumeDrafts).not.toHaveBeenCalled();
  });

  it("does not let a stale unregister remove a newer cache", async () => {
    const old = { resumeDrafts: vi.fn(async () => {}) };
    const current = { resumeDrafts: vi.fn(async () => {}) };
    const unregisterOld = registerOpenPageDrafts("page-1", old);
    registerOpenPageDrafts("page-1", current);
    unregisterOld();

    await resumeOpenPageDrafts("page-1");

    expect(current.resumeDrafts).toHaveBeenCalledOnce();
  });

  it("never rejects when the editor's cache fails", async () => {
    registerOpenPageDrafts("page-1", {
      resumeDrafts: async () => {
        throw new Error("storage");
      },
    });

    await expect(resumeOpenPageDrafts("page-1")).resolves.toBeUndefined();
  });
});
