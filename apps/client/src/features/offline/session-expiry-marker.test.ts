import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeAuthenticatedSession,
  beginSessionExpiry,
  isSessionExpiryPending,
  OFFLINE_DATA_OWNER_KEY,
  onSessionExpirySettled,
  readOfflineDataOwnerHint,
  readPendingRecovery,
  resetSessionExpiryForTests,
  resumeSessionExpiry,
  SESSION_EXPIRY_PENDING_KEY,
  whenSessionExpirySettled,
  type SessionExpiryDeps,
  type StorageLike,
} from "./session-expiry";
import {
  clearOfflineData,
  type ClearOfflineDataDeps,
} from "./clear-offline-data";
import { OFFLINE_EDITING_STORAGE_KEY } from "./offline-editing-settings";

vi.mock("./draft-journals", () => ({
  listPagesWithDrafts: vi.fn(async () => []),
}));
const persistedStore = vi.hoisted(() => ({
  deletePersistedQueryCache: vi.fn(async () => {}),
  stopPersistingQueryCache: vi.fn(),
}));
vi.mock("./persisted-store", () => persistedStore);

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

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the session-expiry marker", () => {
  let cleared: Array<ClearOfflineDataDeps | undefined>;

  beforeEach(() => {
    resetSessionExpiryForTests();
    vi.clearAllMocks();
    cleared = [];
  });

  const deps = (
    storage: StorageLike,
    overrides: SessionExpiryDeps = {},
  ): SessionExpiryDeps => ({
    readDirtyPages: async () => ({
      readable: true,
      records: [
        {
          pageId: "page-1",
          dirtySince: 1,
          updatedAt: 2,
          link: { title: "Policy", slugId: "policy" },
        },
      ],
    }),
    readUploadOutbox: async () => ({ readable: true, records: [] }),
    listDraftPages: async () => [],
    setOfflineDataOwner: async () => true,
    clearOfflineData: async (options) => {
      cleared.push(options);
    },
    explicitLogoutInProgress: () => false,
    storage,
    now: () => 1234,
    ...overrides,
  });

  it("is written by the 401 path before it returns", () => {
    const storage = memoryStorage();

    void beginSessionExpiry(deps(storage));

    expect(isSessionExpiryPending(storage)).toBe(true);
  });

  it("is not written during an explicit logout", async () => {
    const storage = memoryStorage();

    await beginSessionExpiry(
      deps(storage, { explicitLogoutInProgress: () => true }),
    );

    expect(isSessionExpiryPending(storage)).toBe(false);
    expect(cleared).toEqual([]);
  });

  it("is removed only once a run has completed", async () => {
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [SESSION_EXPIRY_PENDING_KEY]: "1",
    });
    const erase = deferred();
    const settled = vi.fn();
    onSessionExpirySettled(settled);

    const run = resumeSessionExpiry(
      deps(storage, {
        clearOfflineData: async (options) => {
          cleared.push(options);
          await erase.promise;
        },
      }),
    );
    await flush();
    expect(cleared).toHaveLength(1);
    expect(isSessionExpiryPending(storage)).toBe(true);
    expect(settled).not.toHaveBeenCalled();

    erase.resolve();
    await run;

    expect(isSessionExpiryPending(storage)).toBe(false);
    expect(settled).toHaveBeenCalledOnce();
  });

  it("is kept when the run fails, so the next boot tries again", async () => {
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [SESSION_EXPIRY_PENDING_KEY]: "1",
    });

    await resumeSessionExpiry(
      deps(storage, {
        clearOfflineData: async () => {
          throw new Error("boom");
        },
      }),
    );

    expect(isSessionExpiryPending(storage)).toBe(true);
  });

  it("resumes under the same preservation rules as the 401 run", async () => {
    // An interrupted run left the owner hint and the registry behind; the
    // resumed one must keep the work and write the login-page notice.
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [SESSION_EXPIRY_PENDING_KEY]: "1",
    });

    await resumeSessionExpiry(deps(storage));

    expect(cleared).toEqual([
      expect.objectContaining({
        preservePageIds: ["page-1"],
        preserveDirtyPages: true,
        keepUserDraftDatabases: true,
      }),
    ]);
    expect(storage.map.get(OFFLINE_DATA_OWNER_KEY)).toBe("user-1");
    expect(readPendingRecovery(storage)?.pages).toEqual([
      { pageId: "page-1", title: "Policy" },
    ]);
    expect(isSessionExpiryPending(storage)).toBe(false);
  });

  it("joins a run already in flight instead of starting a second", async () => {
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-1" });
    const erase = deferred();
    const options = deps(storage, {
      clearOfflineData: async (opts) => {
        cleared.push(opts);
        await erase.promise;
      },
    });

    const resumed = resumeSessionExpiry(options);
    const begun = beginSessionExpiry(options);
    expect(begun).toBe(resumed);

    erase.resolve();
    await Promise.all([resumed, begun]);
    expect(cleared).toHaveLength(1);
    expect(isSessionExpiryPending(storage)).toBe(false);
  });

  it("is cleared by an authenticated boot when an earlier document left it", () => {
    const storage = memoryStorage({ [SESSION_EXPIRY_PENDING_KEY]: "1" });

    acknowledgeAuthenticatedSession(storage);

    expect(isSessionExpiryPending(storage)).toBe(false);
  });

  it("survives an authenticated boot when this document's own 401 set it", () => {
    // The 401 run may still be cut short by its navigation.
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-1" });
    void beginSessionExpiry(
      deps(storage, { clearOfflineData: () => new Promise(() => {}) }),
    );

    acknowledgeAuthenticatedSession(storage);

    expect(isSessionExpiryPending(storage)).toBe(true);
  });

  it("keeps the owner hint for a resume after an erase-only run is cut short", async () => {
    // The fork registry is empty and the edit lives only in upstream's
    // journal. The first run is cut short by the navigation; the resumed one
    // needs the hint to list and announce the journal pages.
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [OFFLINE_EDITING_STORAGE_KEY]: "true",
    });
    const nothingPending = {
      readDirtyPages: async () => ({ readable: true as const, records: [] }),
    };

    void beginSessionExpiry(
      deps(storage, {
        ...nothingPending,
        clearOfflineData: () => new Promise(() => {}),
        listDraftPages: () => new Promise(() => {}),
      }),
    );
    await flush();
    expect(readOfflineDataOwnerHint(storage)).toBe("user-1");

    resetSessionExpiryForTests(); // the next document
    await resumeSessionExpiry(
      deps(storage, {
        ...nothingPending,
        listDraftPages: async () => ["journal-page"],
      }),
    );

    expect(readPendingRecovery(storage)?.pages).toEqual([
      { pageId: "journal-page" },
    ]);
    // Still owned: the journals hold preserved work.
    expect(readOfflineDataOwnerHint(storage)).toBe("user-1");
    expect(isSessionExpiryPending(storage)).toBe(false);
  });

  it("leaves query-cache persistence on in a resumed run, and stops it on a 401", async () => {
    // The resuming document restored nothing; a user signing in there must
    // still get an offline cache.
    const realClear = (options?: ClearOfflineDataDeps) =>
      clearOfflineData({
        indexedDB: null,
        caches: null,
        clearDirtyPages: async () => {},
        clearUploadOutbox: async () => {},
        forgetOwnerHint: () => {},
        forgetPendingRecovery: () => {},
        ...options,
      });
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-1" });

    await resumeSessionExpiry(deps(storage, { clearOfflineData: realClear }));
    expect(persistedStore.deletePersistedQueryCache).toHaveBeenCalledOnce();
    expect(persistedStore.stopPersistingQueryCache).not.toHaveBeenCalled();

    await beginSessionExpiry(deps(storage, { clearOfflineData: realClear }));
    expect(persistedStore.stopPersistingQueryCache).toHaveBeenCalledOnce();
  });

  it("exposes the run in flight, so sign-in can wait for it", async () => {
    const storage = memoryStorage({ [OFFLINE_DATA_OWNER_KEY]: "user-1" });
    const erase = deferred();
    let settled = false;

    void resumeSessionExpiry(
      deps(storage, { clearOfflineData: () => erase.promise }),
    );
    void whenSessionExpirySettled().then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);

    erase.resolve();
    await flush();
    expect(settled).toBe(true);
    await expect(whenSessionExpirySettled()).resolves.toBeUndefined();
  });

  it("neither stamps nor announces once an explicit logout has begun", async () => {
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [OFFLINE_EDITING_STORAGE_KEY]: "true",
    });
    let loggingOut = false;
    const stamp = vi.fn(async () => true);

    await resumeSessionExpiry(
      deps(storage, {
        explicitLogoutInProgress: () => loggingOut,
        readUploadOutbox: async () => {
          loggingOut = true;
          return { readable: true, records: [] };
        },
        setOfflineDataOwner: stamp,
      }),
    );

    expect(stamp).not.toHaveBeenCalled();
    expect(storage.map.has("docmost.offline.pending-recovery")).toBe(false);
  });

  it("does not announce journal pages listed after an explicit logout began", async () => {
    const storage = memoryStorage({
      [OFFLINE_DATA_OWNER_KEY]: "user-1",
      [OFFLINE_EDITING_STORAGE_KEY]: "true",
    });
    let loggingOut = false;

    await resumeSessionExpiry(
      deps(storage, {
        explicitLogoutInProgress: () => loggingOut,
        readDirtyPages: async () => ({ readable: true, records: [] }),
        listDraftPages: async () => {
          loggingOut = true;
          return ["journal-page"];
        },
      }),
    );

    expect(readPendingRecovery(storage)).toBeNull();
  });

  describe("journal-only work", () => {
    const keys = [
      OFFLINE_DATA_OWNER_KEY,
      OFFLINE_EDITING_STORAGE_KEY,
      SESSION_EXPIRY_PENDING_KEY,
      "docmost.offline.pending-recovery",
    ];
    beforeEach(() => {
      localStorage.setItem(OFFLINE_DATA_OWNER_KEY, "user-1");
      localStorage.setItem(OFFLINE_EDITING_STORAGE_KEY, "true");
    });
    afterEach(() => keys.forEach((key) => localStorage.removeItem(key)));

    const journalOnly = (stamp: (id: string) => Promise<boolean>) => ({
      readDirtyPages: async () => ({ readable: true as const, records: [] }),
      readUploadOutbox: async () => ({ readable: true as const, records: [] }),
      listDraftPages: async () => ["journal-page"],
      setOfflineDataOwner: stamp,
      // The real erase, which drops the notice from localStorage.
      clearOfflineData: (options?: ClearOfflineDataDeps) =>
        clearOfflineData({
          indexedDB: null,
          caches: null,
          clearDirtyPages: async () => {},
          clearUploadOutbox: async () => {},
          ...options,
        }),
      explicitLogoutInProgress: () => false,
    });

    it("keeps its notice through the login page's own 401", async () => {
      const stamped: string[] = [];
      const stamp = async (id: string) => {
        stamped.push(id);
        return true;
      };

      await beginSessionExpiry(journalOnly(stamp)); // the page's 401, completed
      resetSessionExpiryForTests(); // the login page
      await beginSessionExpiry(journalOnly(stamp)); // its /users/me 401

      expect(readPendingRecovery()?.pages).toEqual([{ pageId: "journal-page" }]);
      expect(readOfflineDataOwnerHint()).toBe("user-1");
      expect(stamped).toEqual(["user-1", "user-1"]);
      expect(isSessionExpiryPending()).toBe(false);
    });

    it("drops the owner hint when the owner cannot be stamped", async () => {
      await beginSessionExpiry(journalOnly(async () => false));

      expect(readOfflineDataOwnerHint()).toBeNull();
    });
  });
});
