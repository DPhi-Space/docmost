import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOfflineDataOnSessionExpiry,
  clearPendingRecovery,
  forgetOfflineDataOwner,
  OFFLINE_DATA_OWNER_KEY,
  PENDING_RECOVERY_KEY,
  readOfflineDataOwnerHint,
  readPendingRecovery,
  rememberOfflineDataOwner,
  type SessionExpiryDeps,
  type StorageLike,
} from "./session-expiry";
import {
  clearOfflineData,
  type ClearOfflineDataDeps,
} from "./clear-offline-data";
import {
  clearDirtyPages,
  readDirtyPages,
  readOfflineDataOwner,
  setOfflineDataOwner,
  type DirtyPageRecord,
  type DirtyPagesRead,
} from "./dirty-pages";
import type { UploadOutboxRecord } from "./upload-outbox";
import { listPagesWithDrafts } from "./draft-journals";
import { OFFLINE_EDITING_STORAGE_KEY } from "./offline-editing-settings";

vi.mock("./draft-journals", () => ({
  listPagesWithDrafts: vi.fn(async () => []),
}));

function memoryStorage(seed: Record<string, string> = {}): StorageLike & {
  map: Map<string, string>;
} {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

const record = (pageId: string, title?: string): DirtyPageRecord => ({
  pageId,
  dirtySince: 1,
  updatedAt: 2,
  link: title ? { title, slugId: `${pageId}-slug` } : undefined,
});

const OWNED = { [OFFLINE_DATA_OWNER_KEY]: "user-1" };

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

/** Records which databases a real `clearOfflineData` deletes. */
function databasesDeletedBy(names: string[]) {
  const deleted: string[] = [];
  const indexedDB = {
    databases: async () => names.map((name) => ({ name, version: 1 })),
    deleteDatabase(name: string) {
      deleted.push(name);
      const request: Record<string, unknown> = { onsuccess: null };
      queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
      return request;
    },
  } as unknown as IDBFactory;
  const clear = (deps?: ClearOfflineDataDeps) =>
    clearOfflineData({
      ...deps,
      indexedDB,
      caches: null,
      deletePersistedQueryCache: async () => {},
      stopPersistingQueryCache: () => {},
      clearDirtyPages: async () => {},
      clearUploadOutbox: async () => {},
      forgetOwnerHint: () => {},
    });
  return { deleted, clear };
}

describe("clearOfflineDataOnSessionExpiry", () => {
  let cleared: Array<ClearOfflineDataDeps | undefined>;
  let stamped: string[];
  let clear: (deps?: ClearOfflineDataDeps) => Promise<void>;
  let stampOwner: (ownerUserId: string) => Promise<boolean>;

  beforeEach(() => {
    cleared = [];
    stamped = [];
    clear = async (deps) => {
      cleared.push(deps);
    };
    stampOwner = async (ownerUserId) => {
      stamped.push(ownerUserId);
      return true;
    };
  });

  const run = (
    storage: StorageLike,
    pending: DirtyPagesRead,
    overrides: SessionExpiryDeps = {},
  ) =>
    clearOfflineDataOnSessionExpiry({
      readDirtyPages: async () => pending,
      readUploadOutbox: async () => ({ readable: true, records: [] }),
      listDraftPages: async () => [],
      setOfflineDataOwner: stampOwner,
      clearOfflineData: clear,
      storage,
      now: () => 1234,
      ...overrides,
    });

  it("erases everything, exactly like a logout, when nothing is pending", async () => {
    const storage = memoryStorage(OWNED);

    await run(storage, { readable: true, records: [] });

    expect(cleared).toEqual([
      { keepUserDraftDatabases: true, forgetOwnerHint: expect.any(Function) },
    ]);
    expect(stamped).toEqual([]);
    expect(storage.map.get(PENDING_RECOVERY_KEY)).toBeUndefined();
  });

  it("preserves the documents holding unpushed edits, and their registry", async () => {
    // The original defect: this used to delete every `page.*` database,
    // destroying the only copy of the user's work on a mere token expiry.
    const storage = memoryStorage(OWNED);

    await run(storage, {
      readable: true,
      records: [record("p1", "Notes"), record("p2")],
    });

    expect(cleared).toEqual([
      {
        preservePageIds: ["p1", "p2"],
        preserveAllPages: false,
        preserveDirtyPages: true,
        preserveUploadOutbox: false,
        keepUserDraftDatabases: true,
      },
    ]);
  });

  it("preserves the upload outbox when it holds queued uploads, even with no dirty page", async () => {
    // An offline re-save of an existing Excalidraw diagram queues an upload
    // without touching the page's Yjs document, so the dirty registry alone
    // cannot answer "is anything pending".
    const storage = memoryStorage(OWNED);

    await run(
      storage,
      { readable: true, records: [] },
      {
        readUploadOutbox: async () => ({
          readable: true,
          records: [uploadRecord("att-1")],
        }),
      },
    );

    expect(cleared).toEqual([
      {
        preservePageIds: [],
        preserveAllPages: false,
        // True even with no dirty page: the owner stamp lives INSIDE the
        // dirty store, and clearing it would orphan the preserved outbox from
        // its proof of ownership — the state reconcile then erases.
        preserveDirtyPages: true,
        preserveUploadOutbox: true,
        keepUserDraftDatabases: true,
      },
    ]);
    expect(stamped).toEqual(["user-1"]);
    // The hint survives so a later 401 in the same signed-out window cannot
    // re-run the erase branch against the preserved outbox.
    expect(readOfflineDataOwnerHint(storage)).toBe("user-1");
    // And the login page is told about the queued upload (gap #5): the notice
    // used to carry pages only, so outbox-only preservation announced nothing.
    const notice = readPendingRecovery(storage);
    expect(notice).not.toBeNull();
    expect(notice?.uploads).toBe(1);
  });

  it("keeps the owner stamp readable beside an outbox-only preservation (end to end)", async () => {
    // F1 regression: the mocked `clear` above cannot see that clearDirtyPages()
    // wipes the whole store, reserved owner key included. This wires the REAL
    // clearOfflineData + REAL dirty-page store functions over a memory backend
    // and asserts the stamp written before the clear is still there after it.
    const dirtyMap = new Map<string, DirtyPageRecord>();
    const dirtyBackend = {
      get: async (key: string) => dirtyMap.get(key),
      set: async (key: string, value: DirtyPageRecord) =>
        void dirtyMap.set(key, value),
      del: async (key: string) => void dirtyMap.delete(key),
      entries: async () => [...dirtyMap.entries()],
      clear: async () => dirtyMap.clear(),
    };
    const storage = memoryStorage(OWNED);

    await clearOfflineDataOnSessionExpiry({
      storage,
      readDirtyPages: () => readDirtyPages(dirtyBackend),
      readUploadOutbox: async () => ({
        readable: true,
        records: [uploadRecord("att-1")],
      }),
      setOfflineDataOwner: (id) => setOfflineDataOwner(id, dirtyBackend),
      clearOfflineData: (deps) =>
        clearOfflineData({
          ...deps,
          indexedDB: null,
          caches: null,
          deletePersistedQueryCache: async () => {},
          stopPersistingQueryCache: () => {},
          clearDirtyPages: () => clearDirtyPages(dirtyBackend),
          clearUploadOutbox: async () => {},
          forgetOwnerHint: () => forgetOfflineDataOwner(storage),
        }),
    });

    await expect(readOfflineDataOwner(dirtyBackend)).resolves.toEqual({
      status: "known",
      ownerUserId: "user-1",
    });
  });

  it("keeps upstream's per-user draft databases when nothing is pending", async () => {
    // Plain upstream keeps these across a 401; the erase-everything branch
    // must not be stricter than upstream about unacknowledged drafts.
    const { deleted, clear: realClear } = databasesDeletedBy([
      "page.p1",
      "page.p1.user.user-1",
    ]);

    await run(memoryStorage(OWNED), { readable: true, records: [] }, {
      clearOfflineData: realClear,
    });

    expect(deleted).toEqual(["page.p1"]);
  });

  it("keeps per-user drafts with no owner hint, and legacy rules still apply", async () => {
    const { deleted, clear: realClear } = databasesDeletedBy([
      "page.p1",
      "page.p2",
      "page.p2.user.user-1",
    ]);

    await run(memoryStorage(), { readable: true, records: [record("p1")] }, {
      clearOfflineData: realClear,
    });

    // No provable owner: the dirty legacy document goes too, as before.
    expect(deleted).toEqual(["page.p1", "page.p2"]);
  });

  it("keeps per-user drafts beside a preserved legacy document", async () => {
    const { deleted, clear: realClear } = databasesDeletedBy([
      "page.p1",
      "page.p2",
      "page.p2.user.user-1",
    ]);

    await run(memoryStorage(OWNED), { readable: true, records: [record("p1")] }, {
      clearOfflineData: realClear,
    });

    expect(deleted).toEqual(["page.p2"]);
  });

  it("treats an unreadable outbox as pending work, never as empty", async () => {
    const storage = memoryStorage(OWNED);

    await run(
      storage,
      { readable: true, records: [] },
      { readUploadOutbox: async () => ({ readable: false }) },
    );

    expect(cleared[0]).toMatchObject({ preserveUploadOutbox: true });
  });

  it("refuses to preserve outbox work without a provable owner", async () => {
    const storage = memoryStorage();

    await run(
      storage,
      { readable: true, records: [] },
      {
        readUploadOutbox: async () => ({
          readable: true,
          records: [uploadRecord("att-1")],
        }),
      },
    );

    expect(cleared).toEqual([{ keepUserDraftDatabases: true }]);
    expect(stamped).toEqual([]);
  });

  it("refuses to preserve anything when the owner is unknown", async () => {
    // The leak the second round of the audit found: preserved data whose owner
    // was `null` got handed to whoever signed in next. Unattributable data must
    // not survive a session ending, however much work it holds.
    const storage = memoryStorage();

    await run(storage, { readable: true, records: [record("p1", "Notes")] });

    expect(cleared).toEqual([{ keepUserDraftDatabases: true }]);
    expect(stamped).toEqual([]);
    expect(readPendingRecovery(storage)).toBeNull();
  });

  it("refuses to preserve when the owner stamp cannot be written", async () => {
    // Data in IndexedDB with no owner record beside it is indistinguishable
    // from a stranger's.
    const storage = memoryStorage(OWNED);

    await run(
      storage,
      { readable: true, records: [record("p1")] },
      { setOfflineDataOwner: async () => false },
    );

    expect(cleared).toEqual([{ keepUserDraftDatabases: true }]);
    expect(readPendingRecovery(storage)).toBeNull();
  });

  it("stamps the owner into IndexedDB before erasing anything", async () => {
    // Order matters: a browser that dies mid-cleanup must be left holding data
    // that is attributable rather than anonymous.
    const order: string[] = [];
    const storage = memoryStorage(OWNED);

    await run(
      storage,
      { readable: true, records: [record("p1")] },
      {
        setOfflineDataOwner: async () => {
          order.push("stamp");
          return true;
        },
        clearOfflineData: async () => {
          order.push("clear");
        },
      },
    );

    expect(order).toEqual(["stamp", "clear"]);
  });

  it("preserves everything when the registry cannot be read", async () => {
    // "I cannot tell what is pending" must not resolve to "delete it all" —
    // `listDirtyPages` answering `[]` for an unreadable store is exactly how
    // the original defect destroyed work.
    const storage = memoryStorage(OWNED);

    await run(storage, { readable: false });

    expect(cleared).toEqual([
      {
        preservePageIds: [],
        preserveAllPages: true,
        preserveDirtyPages: true,
        preserveUploadOutbox: false,
        keepUserDraftDatabases: true,
      },
    ]);
    expect(stamped).toEqual(["user-1"]);
  });

  it("preserves everything when reading the registry throws outright", async () => {
    const storage = memoryStorage(OWNED);

    await clearOfflineDataOnSessionExpiry({
      readDirtyPages: async () => {
        throw new Error("indexeddb gone");
      },
      setOfflineDataOwner: stampOwner,
      clearOfflineData: clear,
      storage,
    });

    expect(cleared[0]).toMatchObject({ preserveAllPages: true });
  });

  it("announces what it kept, so nothing is preserved in silence", async () => {
    const storage = memoryStorage(OWNED);

    await run(storage, { readable: true, records: [record("p1", "Notes")] });

    expect(readPendingRecovery(storage)).toEqual({
      at: 1234,
      ownerUserId: "user-1",
      pages: [{ pageId: "p1", title: "Notes" }],
      uploads: 0,
    });
  });

  describe("pages held only in upstream's draft journals", () => {
    const JOURNALS_ON = { ...OWNED, [OFFLINE_EDITING_STORAGE_KEY]: "true" };
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("are announced when the fork itself preserves nothing", async () => {
      const storage = memoryStorage(JOURNALS_ON);
      const listedFor: string[] = [];

      await run(storage, { readable: true, records: [] }, {
        listDraftPages: async (userId) => {
          listedFor.push(userId);
          return ["p3"];
        },
      });

      expect(listedFor).toEqual(["user-1"]);
      // Nothing of the fork's is preserved: still the logout path otherwise,
      // except that the journals' owner is kept and stamped.
      expect(cleared).toEqual([
        { keepUserDraftDatabases: true, forgetOwnerHint: expect.any(Function) },
      ]);
      expect(stamped).toEqual(["user-1"]);
      expect(readOfflineDataOwnerHint(storage)).toBe("user-1");
      expect(readPendingRecovery(storage)).toEqual({
        at: 1234,
        ownerUserId: "user-1",
        pages: [{ pageId: "p3" }],
        uploads: 0,
      });
    });

    it("are not listed with the offline-editing switch off", async () => {
      // Nothing would send them without the user reopening each page.
      const storage = memoryStorage(OWNED);
      let listed = false;

      await run(storage, { readable: true, records: [] }, {
        listDraftPages: async () => {
          listed = true;
          return ["p3"];
        },
      });

      expect(listed).toBe(false);
      expect(readPendingRecovery(storage)).toBeNull();
    });

    it("are listed once beside the registry's, which keep their titles", async () => {
      const storage = memoryStorage(JOURNALS_ON);

      await run(storage, { readable: true, records: [record("p1", "Notes")] }, {
        listDraftPages: async () => ["p1", "p2", "p2"],
      });

      expect(readPendingRecovery(storage)?.pages).toEqual([
        { pageId: "p1", title: "Notes" },
        { pageId: "p2" },
      ]);
    });

    it("are not claimed when the journals cannot be listed", async () => {
      for (const listDraftPages of [
        async () => null,
        async () => {
          throw new Error("indexeddb gone");
        },
      ]) {
        const storage = memoryStorage(JOURNALS_ON);

        await run(storage, { readable: true, records: [] }, { listDraftPages });

        expect(readPendingRecovery(storage)).toBeNull();
      }
    });

    it("are not listed without a provable owner", async () => {
      const storage = memoryStorage({
        [OFFLINE_EDITING_STORAGE_KEY]: "true",
      });
      let listed = false;

      await run(storage, { readable: true, records: [] }, {
        listDraftPages: async () => {
          listed = true;
          return ["p3"];
        },
      });

      expect(listed).toBe(false);
      expect(readPendingRecovery(storage)).toBeNull();
    });

    it("are not announced when the owner stamp cannot be written", async () => {
      const storage = memoryStorage(JOURNALS_ON);

      await run(storage, { readable: true, records: [record("p1")] }, {
        setOfflineDataOwner: async () => false,
        listDraftPages: async () => ["p3"],
      });

      expect(readPendingRecovery(storage)).toBeNull();
    });

    it("never delay the cleanup or the fork's own notice", async () => {
      const storage = memoryStorage(JOURNALS_ON);
      let finishListing: (pages: string[]) => void = () => {};

      const done = run(storage, { readable: true, records: [record("p1", "Notes")] }, {
        listDraftPages: () => new Promise((resolve) => (finishListing = resolve)),
      });
      await flush();

      expect(cleared).toHaveLength(1);
      expect(readPendingRecovery(storage)?.pages).toEqual([
        { pageId: "p1", title: "Notes" },
      ]);

      finishListing(["p2"]);
      await done;

      expect(readPendingRecovery(storage)?.pages).toEqual([
        { pageId: "p1", title: "Notes" },
        { pageId: "p2" },
      ]);
    });

    it("never delay the erase when the fork preserves nothing", async () => {
      const storage = memoryStorage({
        ...JOURNALS_ON,
        [PENDING_RECOVERY_KEY]: JSON.stringify({
          at: 1,
          ownerUserId: "user-1",
          pages: [{ pageId: "old" }],
        }),
      });

      void run(storage, { readable: true, records: [] }, {
        listDraftPages: () => new Promise(() => {}),
      });
      await flush();

      expect(cleared).toEqual([
        { keepUserDraftDatabases: true, forgetOwnerHint: expect.any(Function) },
      ]);
      expect(readPendingRecovery(storage)).toBeNull();
    });

    it("do not resurrect a notice dropped before the listing resolved", async () => {
      const storage = memoryStorage(JOURNALS_ON);
      let finishListing: (pages: string[]) => void = () => {};

      const done = run(storage, { readable: true, records: [record("p1")] }, {
        listDraftPages: () => new Promise((resolve) => (finishListing = resolve)),
      });
      await flush();
      expect(readPendingRecovery(storage)).not.toBeNull();

      clearPendingRecovery(storage);
      finishListing(["p2"]);
      await done;

      expect(readPendingRecovery(storage)).toBeNull();
    });

    it("do not overwrite a notice written meanwhile when the fork kept nothing", async () => {
      const storage = memoryStorage(JOURNALS_ON);
      let finishListing: (pages: string[]) => void = () => {};
      const other = JSON.stringify({
        at: 9,
        ownerUserId: "user-2",
        pages: [{ pageId: "theirs" }],
      });

      const done = run(storage, { readable: true, records: [] }, {
        listDraftPages: () => new Promise((resolve) => (finishListing = resolve)),
      });
      await flush();
      storage.setItem(PENDING_RECOVERY_KEY, other);
      finishListing(["p3"]);
      await done;

      expect(storage.map.get(PENDING_RECOVERY_KEY)).toBe(other);
    });

    it("replace a stale notice rather than adding to it", async () => {
      const storage = memoryStorage({
        ...JOURNALS_ON,
        [PENDING_RECOVERY_KEY]: JSON.stringify({
          at: 1,
          ownerUserId: "user-1",
          pages: [{ pageId: "old" }],
        }),
      });

      await run(storage, { readable: true, records: [] }, {
        listDraftPages: async () => ["p3"],
      });

      expect(readPendingRecovery(storage)?.pages).toEqual([{ pageId: "p3" }]);
    });

    it("are listed by default without counting unreadable journals", async () => {
      const storage = memoryStorage(JOURNALS_ON);

      await clearOfflineDataOnSessionExpiry({
        readDirtyPages: async () => ({ readable: true, records: [] }),
        readUploadOutbox: async () => ({ readable: true, records: [] }),
        clearOfflineData: clear,
        storage,
      });

      expect(listPagesWithDrafts).toHaveBeenCalledWith("user-1", {
        includeUnreadable: false,
      });
    });
  });

  it("does nothing during an explicit logout, whose own erase runs instead", async () => {
    // A logout on an already-expired session answers 401, which lands here.
    const storage = memoryStorage({
      ...OWNED,
      [OFFLINE_EDITING_STORAGE_KEY]: "true",
    });
    let listed = false;

    await run(storage, { readable: true, records: [record("p1", "Notes")] }, {
      explicitLogoutInProgress: () => true,
      listDraftPages: async () => {
        listed = true;
        return ["p2"];
      },
    });

    expect(cleared).toEqual([]);
    expect(stamped).toEqual([]);
    expect(listed).toBe(false);
    expect(readPendingRecovery(storage)).toBeNull();
    expect(readOfflineDataOwnerHint(storage)).toBe("user-1");
  });

  it("drops the owner hint when it erases", async () => {
    const storage = memoryStorage(OWNED);

    await run(storage, { readable: true, records: [] });

    expect(readOfflineDataOwnerHint(storage)).toBeNull();
  });

  it("keeps the owner hint when it preserves", async () => {
    const storage = memoryStorage(OWNED);

    await run(storage, { readable: true, records: [record("p1")] });

    expect(readOfflineDataOwnerHint(storage)).toBe("user-1");
  });

  it("drops a stale notice when the new expiry has nothing to keep", async () => {
    const storage = memoryStorage({
      ...OWNED,
      [PENDING_RECOVERY_KEY]: JSON.stringify({
        at: 1,
        ownerUserId: "user-1",
        pages: [{ pageId: "old" }],
      }),
    });

    await run(storage, { readable: true, records: [] });

    expect(readPendingRecovery(storage)).toBeNull();
  });
});

describe("readPendingRecovery", () => {
  it("is null with nothing stored", () => {
    expect(readPendingRecovery(memoryStorage())).toBeNull();
  });

  it("survives a corrupt record rather than breaking the login page", () => {
    expect(
      readPendingRecovery(memoryStorage({ [PENDING_RECOVERY_KEY]: "{oops" })),
    ).toBeNull();
  });

  it("ignores a record that names no pages and no uploads", () => {
    expect(
      readPendingRecovery(
        memoryStorage({
          [PENDING_RECOVERY_KEY]: JSON.stringify({ at: 1, pages: [] }),
        }),
      ),
    ).toBeNull();
    expect(
      readPendingRecovery(
        memoryStorage({
          [PENDING_RECOVERY_KEY]: JSON.stringify({
            at: 1,
            pages: [],
            uploads: 0,
          }),
        }),
      ),
    ).toBeNull();
  });

  it("renders a notice for outbox-only preserved work (gap #5)", () => {
    // An Excalidraw re-save queues an upload without touching the ydoc, so a
    // session can expire holding uploads but zero dirty pages. The notice used
    // to read that state as "nothing preserved" and render nothing.
    const notice = readPendingRecovery(
      memoryStorage({
        [PENDING_RECOVERY_KEY]: JSON.stringify({
          at: 1,
          ownerUserId: "user-1",
          pages: [],
          uploads: 2,
        }),
      }),
    );
    expect(notice).not.toBeNull();
    expect(notice?.uploads).toBe(2);
  });

  it("still accepts pre-#21 notices that carry only pages", () => {
    const notice = readPendingRecovery(
      memoryStorage({
        [PENDING_RECOVERY_KEY]: JSON.stringify({
          at: 1,
          ownerUserId: "user-1",
          pages: [{ pageId: "p1", title: "Notes" }],
        }),
      }),
    );
    expect(notice?.pages).toHaveLength(1);
  });

  it("tolerates storage that throws", () => {
    const hostile: StorageLike = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    expect(readPendingRecovery(hostile)).toBeNull();
  });
});

describe("the offline data owner hint", () => {
  it("round-trips the id", () => {
    const storage = memoryStorage();
    rememberOfflineDataOwner("user-9", storage);
    expect(readOfflineDataOwnerHint(storage)).toBe("user-9");
  });

  it("does not record an absent id over a known one", () => {
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-9" });
    rememberOfflineDataOwner(undefined, storage);
    expect(readOfflineDataOwnerHint(storage)).toBe("user-9");
  });

  it("is forgettable, so a shared machine keeps no stable identifier", () => {
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-9" });

    forgetOfflineDataOwner(storage);

    expect(readOfflineDataOwnerHint(storage)).toBeNull();
  });
});

describe("clearPendingRecovery", () => {
  it("removes the notice", () => {
    const storage = memoryStorage({ [PENDING_RECOVERY_KEY]: "{}" });
    clearPendingRecovery(storage);
    expect(storage.map.has(PENDING_RECOVERY_KEY)).toBe(false);
  });
});
