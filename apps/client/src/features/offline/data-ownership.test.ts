/**
 * The three leak triggers an audit found in the first session-expiry fix, each
 * one now a test, plus the reader-side refusal that makes a missed cleanup
 * inert rather than dangerous.
 *
 * Every original trigger ended the same way: the previous user's document text
 * on the next user's screen, and pushed to the server under their identity.
 */

import { act, renderHook } from "@testing-library/react";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearOfflineData,
  type ClearOfflineDataDeps,
} from "./clear-offline-data";
import {
  getOwnershipStatus,
  offlineDataIsOurs,
  reconcileOfflineDataOwnership,
  resetOwnershipForTests,
  useOfflineDataOwnerId,
} from "./data-ownership";
import type {
  DirtyPageRecord,
  DirtyPagesRead,
  OfflineDataOwner,
} from "./dirty-pages";
import type { UploadOutboxRead, UploadOutboxRecord } from "./upload-outbox";

function harness(
  owner: OfflineDataOwner,
  pages: DirtyPagesRead = { readable: true, records: [] },
  outbox: UploadOutboxRead = { readable: true, records: [] },
) {
  const cleared: string[] = [];
  return {
    cleared,
    deps: {
      readOfflineDataOwner: async () => owner,
      readDirtyPages: async () => pages,
      readUploadOutbox: async () => outbox,
      clearOfflineData: async () => {
        cleared.push("cleared");
      },
    },
  };
}

/** The real `clearOfflineData` over `indexedDB`, every other store stubbed. */
function realClear(indexedDB: IDBFactory) {
  return (deps?: ClearOfflineDataDeps) =>
    clearOfflineData({
      ...deps,
      indexedDB,
      caches: null,
      deletePersistedQueryCache: async () => {},
      stopPersistingQueryCache: () => {},
      clearPageSyncMarkers: async () => {},
      clearPageSyncMarkersExcept: async () => {},
      clearDirtyPages: async () => {},
      clearUploadOutbox: async () => {},
      forgetOwnerHint: () => {},
    });
}

async function createDatabases(factory: IDBFactory, names: string[]) {
  for (const name of names) {
    await new Promise<void>((resolve, reject) => {
      const request = factory.open(name);
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }
}

const record = (pageId: string): DirtyPageRecord => ({
  pageId,
  dirtySince: 1,
  updatedAt: 1,
});

const uploadRecord = (attachmentId: string): UploadOutboxRecord => ({
  attachmentId,
  pageId: "page-1",
  kind: "excalidraw",
  nodeType: "excalidraw",
  mode: "overwrite",
  blob: new Blob(["svg"]),
  fileName: "diagram.excalidraw.svg",
  mimeType: "image/svg+xml",
  createdAt: 1,
  updatedAt: 1,
  status: "pending",
});

describe("offlineDataIsOurs", () => {
  beforeEach(resetOwnershipForTests);

  it("is false before anything has been established", () => {
    // The default has to be refusal. Nothing needs to go right for this to
    // hold; something has to go right to leave it.
    expect(offlineDataIsOurs()).toBe(false);
    expect(getOwnershipStatus()).toBe("unknown");
  });
});

describe("reconcileOfflineDataOwnership", () => {
  beforeEach(resetOwnershipForTests);

  it("opens the readers on a browser that has never held offline data", async () => {
    const h = harness({ status: "none" }, { readable: true, records: [] });

    await expect(
      reconcileOfflineDataOwnership("user-1", h.deps),
    ).resolves.toBe("clean");

    expect(offlineDataIsOurs()).toBe(true);
    expect(h.cleared).toEqual([]);
  });

  it("does not assume unstamped data is ours", async () => {
    // Every authenticated boot stamps the disk, so an absent stamp *should*
    // mean "fresh browser". It is not proof of it: a stamp write can fail on
    // quota, and `redirectToLogin` does not await the session-expiry cleanup
    // before navigating, so the write can be killed in flight. Work nobody has
    // claimed is indistinguishable from a stranger's from the next user's
    // point of view.
    const h = harness(
      { status: "none" },
      { readable: true, records: [record("p1")] },
    );

    await expect(reconcileOfflineDataOwnership("user-2", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
  });

  it("keeps upstream's per-user draft databases when it erases", async () => {
    // They are scoped to their user by upstream's naming, so a mismatch is no
    // reason to destroy another account's unacknowledged edits.
    const deleted: string[] = [];
    const indexedDB = {
      databases: async () =>
        ["page.p1", "page.p1.user.alice", "page.p2.user.bob"].map((name) => ({
          name,
          version: 1,
        })),
      deleteDatabase(name: string) {
        deleted.push(name);
        const request: Record<string, unknown> = { onsuccess: null };
        queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
        return request;
      },
    } as unknown as IDBFactory;
    const h = harness({ status: "known", ownerUserId: "alice" });

    await expect(
      reconcileOfflineDataOwnership("bob", {
        ...h.deps,
        clearOfflineData: realClear(indexedDB),
      }),
    ).resolves.toBe("erased");

    expect(deleted).toEqual(["page.p1"]);
  });

  it("keeps per-user draft databases when it erases an unstamped disk holding work", async () => {
    const factory = new FakeIDBFactory();
    await createDatabases(factory, ["page.p1", "page.p1.user.alice"]);
    const h = harness(
      { status: "none" },
      { readable: true, records: [record("p1")] },
    );

    await expect(
      reconcileOfflineDataOwnership("bob", {
        ...h.deps,
        clearOfflineData: realClear(factory),
      }),
    ).resolves.toBe("erased");

    const names = (await factory.databases()).map((info) => info.name);
    expect(names).toEqual(["page.p1.user.alice"]);
  });

  it("erases when the stamp is absent and the records cannot be read", async () => {
    const h = harness({ status: "none" }, { readable: false });

    await expect(reconcileOfflineDataOwnership("user-2", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
  });

  it("erases unstamped disks whose UPLOAD OUTBOX holds work, even with no dirty page", async () => {
    // The leak this pins: an Excalidraw re-save queues a blob without touching
    // any ydoc, so the dirty registry alone reads such a disk as clean — and
    // the previous user's drawing would replay under the next user's cookie
    // (or be offered to them as a Download from the blocked list).
    const h = harness(
      { status: "none" },
      { readable: true, records: [] },
      { readable: true, records: [uploadRecord("att-1")] },
    );

    await expect(reconcileOfflineDataOwnership("user-2", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
    expect(offlineDataIsOurs()).toBe(true); // erased, then opened
  });

  it("erases when the stamp is absent and the outbox cannot be read", async () => {
    // "I cannot tell what the outbox holds" must never read as "it is empty".
    const h = harness(
      { status: "none" },
      { readable: true, records: [] },
      { readable: false },
    );

    await expect(reconcileOfflineDataOwnership("user-2", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
  });

  it("still reads a genuinely fresh browser as clean — empty registry AND empty outbox", async () => {
    const h = harness(
      { status: "none" },
      { readable: true, records: [] },
      { readable: true, records: [] },
    );

    await expect(reconcileOfflineDataOwnership("user-1", h.deps)).resolves.toBe(
      "clean",
    );

    expect(h.cleared).toEqual([]);
  });

  it("does not consult the records once the stamp answers", async () => {
    // The stamp is the answer when it exists; the record check is only the
    // fallback for the case where it does not.
    let asked = 0;
    const h = harness({ status: "known", ownerUserId: "user-1" });

    await reconcileOfflineDataOwnership("user-1", {
      ...h.deps,
      readDirtyPages: async () => {
        asked += 1;
        return { readable: true, records: [] };
      },
      readUploadOutbox: async () => {
        asked += 1;
        return { readable: true, records: [] };
      },
    });

    expect(asked).toBe(0);
  });

  it("opens the readers for the owner", async () => {
    const h = harness({ status: "known", ownerUserId: "user-1" });

    await expect(reconcileOfflineDataOwnership("user-1", h.deps)).resolves.toBe(
      "ours",
    );

    expect(offlineDataIsOurs()).toBe(true);
    expect(h.cleared).toEqual([]);
  });

  it("erases when a different account signs in (T1f/T1i)", async () => {
    // Reached in the audit three ways. The trigger is now the *presence of the
    // data* — never a notice, which the old code consumed on the first sign-in
    // and then treated as "settled" on the second.
    const h = harness({ status: "known", ownerUserId: "alice" });

    await expect(reconcileOfflineDataOwnership("bob", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
  });

  it("erases when the owner stamp cannot be read", async () => {
    // "I cannot tell whose this is" and "it is someone else's" are the same
    // thing from the next user's point of view.
    const h = harness({ status: "unreadable" });

    await expect(reconcileOfflineDataOwnership("bob", h.deps)).resolves.toBe(
      "erased",
    );

    expect(h.cleared).toEqual(["cleared"]);
  });

  it("never opens the readers before the erase has finished", async () => {
    // Order is the whole guarantee: opening first would leave a window in
    // which the manager could push a stranger's document.
    const seen: boolean[] = [];
    const h = harness({ status: "known", ownerUserId: "alice" });

    await reconcileOfflineDataOwnership("bob", {
      ...h.deps,
      clearOfflineData: async () => {
        seen.push(offlineDataIsOurs());
      },
    });

    expect(seen).toEqual([false]);
    expect(offlineDataIsOurs()).toBe(true);
  });

  it("defers, without erasing, while no user is known", async () => {
    // Erasing here would destroy the signed-in user's own pending work every
    // time the user query happened to be slow. Refusing to decide costs
    // nothing: the readers stay closed and no page renders without a user.
    const h = harness({ status: "known", ownerUserId: "alice" });

    await expect(reconcileOfflineDataOwnership(null, h.deps)).resolves.toBe(
      "deferred",
    );

    expect(h.cleared).toEqual([]);
    expect(offlineDataIsOurs()).toBe(false);
  });

  it("closes the readers again if a later reconcile cannot decide", async () => {
    const h = harness({ status: "none" });
    await reconcileOfflineDataOwnership("user-1", h.deps);
    expect(offlineDataIsOurs()).toBe(true);

    await reconcileOfflineDataOwnership(undefined, h.deps);

    expect(offlineDataIsOurs()).toBe(false);
  });
});

describe("useOfflineDataOwnerId", () => {
  beforeEach(resetOwnershipForTests);

  it("publishes the settled user only once the data is ours", async () => {
    const { result } = renderHook(() => useOfflineDataOwnerId());
    expect(result.current).toBeNull();

    await act(() =>
      reconcileOfflineDataOwnership(
        "alice",
        harness({ status: "known", ownerUserId: "alice" }).deps,
      ),
    );
    expect(result.current).toBe("alice");

    await act(() => reconcileOfflineDataOwnership(null));
    expect(result.current).toBeNull();
  });
});
