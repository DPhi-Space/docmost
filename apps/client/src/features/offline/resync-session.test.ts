/**
 * Background push of upstream's draft journal, end to end in the client: the
 * real `PageDraftCache`, `PageCollabSocket` and `HocuspocusProvider` over a
 * fake WebSocket that answers like the Hocuspocus server does (auth scope,
 * SyncStep2 + SyncStep1, one SyncStatus per received write).
 */

import "fake-indexeddb/auto";
import {
  HocuspocusProvider,
  MessageType,
  type onMessageParameters,
} from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  messageYjsUpdate,
} from "y-protocols/sync";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageDraftCache } from "@/features/editor/hooks/page-draft-cache";
import {
  draftJournalName,
  journalHasDrafts,
  listPagesWithDrafts,
} from "./draft-journals";
import { openResyncSession } from "./resync-session";
import {
  registerOpenPageDrafts,
  resetOpenPageForTests,
  resumeOpenPageDrafts,
} from "./open-page-registry";
import { resyncPage, type ResyncTarget } from "./resync-page";

vi.mock("@/lib/config", () => ({ getCollaborationUrl: () => "ws://collab" }));

const USER = "user-1";
const editorOrigin = { key: "y-sync$" };
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

type Scope = "read-write" | "readonly" | "denied";

const server = {
  doc: new Y.Doc(),
  scope: "read-write" as Scope,
  refuseWrites: false,
  /** After refusing a write, also send a stray SyncStatus(1). */
  ackAfterRefusal: false,
  accepting: true,
  /** Non-empty SyncStep2/Update payloads the server received. */
  writes: [] as Uint8Array[],
};

const webSockets: FakeWebSocket[] = [];

class FakeWebSocket {
  readyState = 0;
  binaryType = "arraybuffer";
  private handlers: Record<string, ((event: unknown) => void)[]> = {};
  constructor(public url: string) {
    webSockets.push(this);
    if (!server.accepting) return;
    setTimeout(() => {
      this.readyState = 1;
      this.fire("open", {});
    }, 0);
  }
  addEventListener(name: string, handler: (event: unknown) => void) {
    (this.handlers[name] ??= []).push(handler);
  }
  removeEventListener(name: string, handler: (event: unknown) => void) {
    this.handlers[name] = (this.handlers[name] ?? []).filter((h) => h !== handler);
  }
  close() {
    this.readyState = 3;
  }
  send(data: Uint8Array) {
    const frame = new Uint8Array(data);
    setTimeout(() => this.receive(frame), 0);
  }
  private fire(name: string, event: unknown) {
    for (const handler of this.handlers[name] ?? []) handler(event);
  }
  private reply(name: string, write: (encoder: encoding.Encoder) => void) {
    const encoder = encoding.createEncoder();
    encoding.writeVarString(encoder, name);
    write(encoder);
    const data = encoding.toUint8Array(encoder);
    setTimeout(() => {
      if (this.readyState === 1) this.fire("message", { data: data.buffer });
    }, 0);
  }
  private receive(frame: Uint8Array) {
    if (this.readyState !== 1 || frame.length <= 1) return;
    const decoder = decoding.createDecoder(frame);
    const name = decoding.readVarString(decoder);
    const type = decoding.readVarUint(decoder);
    if (type === MessageType.Auth) {
      this.reply(name, (e) => {
        encoding.writeVarUint(e, MessageType.Auth);
        if (server.scope === "denied") {
          encoding.writeVarUint(e, 1);
          encoding.writeVarString(e, "permission-denied");
        } else {
          encoding.writeVarUint(e, 2);
          encoding.writeVarString(e, server.scope);
        }
      });
      return;
    }
    if (type !== MessageType.Sync) return;
    const subtype = decoding.readVarUint(decoder);
    const payload = decoding.readVarUint8Array(decoder);
    if (subtype === messageYjsSyncStep1) {
      this.reply(name, (e) => {
        encoding.writeVarUint(e, MessageType.Sync);
        encoding.writeVarUint(e, messageYjsSyncStep2);
        encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(server.doc, payload));
      });
      this.reply(name, (e) => {
        encoding.writeVarUint(e, MessageType.Sync);
        encoding.writeVarUint(e, messageYjsSyncStep1);
        encoding.writeVarUint8Array(e, Y.encodeStateVector(server.doc));
      });
      return;
    }
    if (subtype !== messageYjsSyncStep2 && subtype !== messageYjsUpdate) return;
    const empty = payload.length === 2 && payload[0] === 0 && payload[1] === 0;
    if (!empty) server.writes.push(payload);
    const accepted = empty || (server.scope === "read-write" && !server.refuseWrites);
    if (accepted && !empty) Y.applyUpdate(server.doc, payload);
    this.reply(name, (e) => {
      encoding.writeVarUint(e, MessageType.SyncStatus);
      encoding.writeVarInt(e, accepted ? 1 : 0);
    });
    if (!accepted && server.ackAfterRefusal)
      this.reply(name, (e) => {
        encoding.writeVarUint(e, MessageType.SyncStatus);
        encoding.writeVarInt(e, 1);
      });
  }
}

function installLocks() {
  const held = new Set<string>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      async request(
        name: string,
        _options: unknown,
        callback: (lock: unknown) => Promise<void> | void,
      ) {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  });
}

let pageId: string;
const caches: PageDraftCache[] = [];

function confirm(cache: PageDraftCache, update: Uint8Array) {
  cache.incoming(
    {
      readVarUint: () => messageYjsSyncStep2,
      readVarUint8Array: () => update,
    } as unknown as onMessageParameters["message"],
    MessageType.Sync,
  );
}

function text(doc: Y.Doc) {
  return doc.getText("body").toString();
}

/** A page synced once online for `user`, holding the server's baseline. */
async function syncedOnce(user = USER, page = pageId) {
  const cache = new PageDraftCache(page, user, vi.fn());
  await cache.restore();
  confirm(cache, Y.encodeStateAsUpdate(server.doc));
  await sleep(20);
  cache.close();
}

/** An editor tab that edits the page offline; closed unless `keepOpen`. */
async function editOffline(words: string, keepOpen = false, user = USER, page = pageId) {
  const cache = new PageDraftCache(page, user, vi.fn());
  caches.push(cache);
  await cache.restore();
  const body = cache.ydoc.getText("body");
  cache.ydoc.transact(() => body.insert(body.length, words), editorOrigin);
  await sleep(20);
  if (!keepOpen) cache.close();
  return cache;
}

const sessionOptions = {
  url: "ws://collab",
  WebSocketPolyfill: FakeWebSocket,
};

function push(
  target: Partial<ResyncTarget> = {},
  timeoutMs = 2_000,
  shouldAbort = () => false,
) {
  return resyncPage(
    { pageId, userId: USER, legacy: false, ...target },
    {
      openSession: (t, token) =>
        openResyncSession(t, token, { ...sessionOptions, shouldAbort }),
      getToken: async () => "token",
      isTokenExpired: () => false,
      shouldAbort,
      wait: sleep,
      now: () => Date.now(),
      timeoutMs,
      pollMs: 10,
    },
  );
}

const hasDrafts = () => journalHasDrafts(draftJournalName(pageId, USER));

/** The raw keys of the journal's `custom` store. */
async function journalKeys(): Promise<IDBValidKey[]> {
  const request = indexedDB.open(draftJournalName(pageId, USER));
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const keys = db.transaction("custom").objectStore("custom").getAllKeys();
    return await new Promise((resolve, reject) => {
      keys.onsuccess = () => resolve(keys.result);
      keys.onerror = () => reject(keys.error);
    });
  } finally {
    db.close();
  }
}

/** Nothing of upstream's rollback (`discard()`) may have run. */
async function expectNoRollback() {
  const keys = (await journalKeys()).filter(Array.isArray) as unknown[][];
  expect(keys.some((key) => key[0] === "draft")).toBe(true);
  expect(keys.some((key) => key[0] === "draft-requires-write")).toBe(false);
  expect(keys.some((key) => key[0] === "refused-copy")).toBe(false);
  expect(Object.keys(localStorage).some((key) => key.includes(".refused."))).toBe(
    false,
  );
}

async function writeLegacyDocument(words: string) {
  const legacy = new Y.Doc();
  Y.applyUpdate(legacy, Y.encodeStateAsUpdate(server.doc));
  const body = legacy.getText("body");
  body.insert(body.length, words);
  const persistence = new IndexeddbPersistence(`page.${pageId}`, legacy);
  await persistence.whenSynced;
  await persistence.destroy();
}

beforeEach(async () => {
  pageId = crypto.randomUUID();
  server.doc = new Y.Doc();
  server.doc.getText("body").insert(0, "baseline");
  server.scope = "read-write";
  server.refuseWrites = false;
  server.ackAfterRefusal = false;
  server.accepting = true;
  webSockets.length = 0;
  resetOpenPageForTests();
  server.writes = [];
  installLocks();
  await syncedOnce();
});

afterEach(() => {
  caches.splice(0).forEach((cache) => cache.close());
  Reflect.deleteProperty(navigator, "locks");
});

describe("background push of the draft journal", () => {
  it("pushes a closed tab's drafts and removes them once acknowledged", async () => {
    await editOffline(" offline");
    expect(await hasDrafts()).toBe(true);

    await expect(push()).resolves.toEqual({ status: "synced" });

    expect(text(server.doc)).toBe("baseline offline");
    expect(await hasDrafts()).toBe(false);
    const reopened = new PageDraftCache(pageId, USER, vi.fn());
    caches.push(reopened);
    await reopened.restore();
    expect(text(reopened.ydoc)).toBe("baseline offline");
    expect(reopened.hasPending).toBe(false);
  });

  it("reports a read-only page as blocked, sends nothing and keeps the drafts", async () => {
    await editOffline(" offline");
    server.scope = "readonly";

    await expect(push()).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });

    expect(server.writes).toEqual([]);
    expect(text(server.doc)).toBe("baseline");
    expect(await hasDrafts()).toBe(true);
  });

  it("reports a refused write as blocked and keeps the drafts", async () => {
    await editOffline(" offline");
    server.refuseWrites = true;

    await expect(push()).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });

    expect(await hasDrafts()).toBe(true);
  });

  it("reports a denied page as blocked, given a valid token", async () => {
    await editOffline(" offline");
    server.scope = "denied";

    await expect(push()).resolves.toEqual({ status: "blocked", reason: "no-access" });
    expect(await hasDrafts()).toBe(true);
  });

  it("retries, leaving the journal untouched, when the server never answers", async () => {
    await editOffline(" offline");
    server.accepting = false;

    await expect(push({}, 300)).resolves.toEqual({
      status: "retry",
      reason: "no-handshake",
    });
    expect(await hasDrafts()).toBe(true);
  });

  it("leaves a live tab's drafts to that tab, then pushes them once it closes", async () => {
    const liveTab = await editOffline(" live", true);

    await expect(push()).resolves.toEqual({ status: "held" });
    expect(text(server.doc)).toBe("baseline");
    expect(await hasDrafts()).toBe(true);

    liveTab.close();
    await expect(push()).resolves.toEqual({ status: "synced" });
    expect(text(server.doc)).toBe("baseline live");
    expect(await hasDrafts()).toBe(false);
  });

  it("migrates a legacy y-indexeddb document into the journal and pushes it", async () => {
    await writeLegacyDocument(" legacy");

    await expect(push({ legacy: true })).resolves.toEqual({ status: "synced" });

    expect(text(server.doc)).toBe("baseline legacy");
    expect(await hasDrafts()).toBe(false);
  });

  it("does not create a legacy database for a legacy entry that has none", async () => {
    await expect(push({ legacy: true })).resolves.toEqual({ status: "synced" });

    const names = (await indexedDB.databases()).map((info) => info.name);
    expect(names).not.toContain(`page.${pageId}`);
  });

  it("reads a legacy document the browser's database listing leaves out", async () => {
    await writeLegacyDocument(" legacy");
    const databases = vi.spyOn(indexedDB, "databases").mockResolvedValue([]);

    await expect(push({ legacy: true })).resolves.toEqual({ status: "synced" });

    expect(text(server.doc)).toBe("baseline legacy");
    databases.mockRestore();
  });

  it("keeps its own migrated draft, without a rollback, when a write is refused", async () => {
    await writeLegacyDocument(" legacy");
    server.refuseWrites = true;

    await expect(push({ legacy: true })).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });

    await expectNoRollback();
  });

  it("keeps its own migrated draft, without a rollback, on a read-only page", async () => {
    await writeLegacyDocument(" legacy");
    server.scope = "readonly";

    await expect(push({ legacy: true })).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });

    expect(server.writes).toEqual([]);
    await expectNoRollback();
  });

  it("never lets a later acknowledgement confirm a refused packet", async () => {
    await editOffline(" offline");
    server.refuseWrites = true;
    server.ackAfterRefusal = true;

    await expect(push()).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });
    await sleep(30);

    expect(await hasDrafts()).toBe(true);
  });

  it("hands the drafts it held to an editor that opened the page mid-push", async () => {
    await editOffline(" offline");
    server.accepting = false;
    let editorOpen = false;
    const outcome = push({}, 2_000, () => editorOpen);
    await sleep(30);

    // The editor authenticates while the session still holds the draft locks.
    const editor = new PageDraftCache(pageId, USER, vi.fn());
    caches.push(editor);
    await editor.restore();
    await editor.authenticated(true);
    expect(text(editor.ydoc)).toBe("baseline");
    registerOpenPageDrafts(pageId, editor);
    editorOpen = true;

    await expect(outcome).resolves.toEqual({ status: "aborted" });
    await resumeOpenPageDrafts(pageId);

    expect(text(editor.ydoc)).toBe("baseline offline");
  });

  it("does not open the journal at all when the editor already has the page", async () => {
    await editOffline(" offline");

    await expect(
      openResyncSession({ pageId, userId: USER, legacy: false }, "token", {
        ...sessionOptions,
        shouldAbort: () => true,
      }),
    ).rejects.toThrow();
    expect(webSockets).toHaveLength(0);

    const editor = new PageDraftCache(pageId, USER, vi.fn());
    caches.push(editor);
    await editor.restore();
    expect(text(editor.ydoc)).toBe("baseline offline");
  });

  it("closes its socket even when an earlier teardown step throws", async () => {
    await editOffline(" offline");
    server.accepting = false;
    const session = await openResyncSession(
      { pageId, userId: USER, legacy: false },
      "token",
      sessionOptions,
    );
    await sleep(10);
    const ws = webSockets.at(-1)!;
    ws.readyState = 1;
    const destroy = vi
      .spyOn(HocuspocusProvider.prototype, "destroy")
      .mockImplementationOnce(() => {
        throw new Error("provider teardown failed");
      });

    expect(() => session.destroy()).toThrow("provider teardown failed");
    destroy.mockRestore();

    expect(ws.readyState).toBe(3);
    // The cache was closed too: its draft locks are free for an editor.
    await sleep(0);
    const editor = new PageDraftCache(pageId, USER, vi.fn());
    caches.push(editor);
    await editor.restore();
    expect(text(editor.ydoc)).toBe("baseline offline");
  });
});

describe("listPagesWithDrafts", () => {
  it("lists only the given user's journals holding drafts, and opens no other user's", async () => {
    const otherPage = crypto.randomUUID();
    const cleanPage = crypto.randomUUID();
    await editOffline(" mine");
    await syncedOnce("user-2", otherPage);
    await editOffline(" theirs", false, "user-2", otherPage);
    await syncedOnce(USER, cleanPage);
    const open = vi.spyOn(indexedDB, "open");

    const pages = await listPagesWithDrafts(USER);

    expect(pages).toContain(pageId);
    expect(pages).not.toContain(otherPage);
    expect(pages).not.toContain(cleanPage);
    const opened = open.mock.calls.map(([name]) => name);
    expect(opened.some((name) => name.includes(".user.user-2"))).toBe(false);
    open.mockRestore();
  });

  it("answers null when databases cannot be enumerated and no page is known", async () => {
    const factory = { open: indexedDB.open.bind(indexedDB) } as unknown as IDBFactory;

    await expect(listPagesWithDrafts(USER, { idb: factory })).resolves.toBeNull();
  });

  it("probes the known pages' journals when databases cannot be enumerated", async () => {
    const cleanPage = crypto.randomUUID();
    await editOffline(" mine");
    await syncedOnce(USER, cleanPage);
    const open = vi.spyOn(indexedDB, "open");
    const factory = {
      open: (name: string) => indexedDB.open(name),
    } as unknown as IDBFactory;

    const pages = await listPagesWithDrafts(USER, {
      idb: factory,
      knownPageIds: () => [pageId, cleanPage, pageId],
    });

    expect(pages).toEqual([pageId]);
    expect(open.mock.calls.every(([name]) => String(name).endsWith(`.user.${USER}`))).toBe(
      true,
    );
    open.mockRestore();
  });

  it("never creates the journal it probes", async () => {
    const absent = crypto.randomUUID();
    const name = draftJournalName(absent, USER);

    await expect(journalHasDrafts(name)).resolves.toBe(false);

    // Some implementations (fake-indexeddb among them) keep a version-0 shell
    // after an aborted creation; it has no layout and the editor upgrades it.
    const kept = (await indexedDB.databases()).find((info) => info.name === name);
    expect(kept?.version ?? 0).toBe(0);
    const editor = new PageDraftCache(absent, USER, vi.fn());
    caches.push(editor);
    await editor.restore();
  });

  it("lists an unreadable journal only when asked to", async () => {
    const broken = crypto.randomUUID();
    const factory = {
      databases: async () => [{ name: draftJournalName(broken, USER), version: 1 }],
      open: () => {
        const request = { error: new Error("unreadable") } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => request.onerror?.(new Event("error")));
        return request;
      },
    } as unknown as IDBFactory;

    await expect(listPagesWithDrafts(USER, { idb: factory })).resolves.toEqual([broken]);
    await expect(
      listPagesWithDrafts(USER, { idb: factory, includeUnreadable: false }),
    ).resolves.toEqual([]);
  });
});
