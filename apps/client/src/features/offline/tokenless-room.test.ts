/**
 * What an offline-mounted editor room relies on, with the real draft cache,
 * the real shared socket class and a real provider: edits made under a
 * tokenless provider are journaled and survive a reload, and nothing connects
 * without a token. The hand-over to the authenticated provider is pinned by
 * `tokenless-provider-close.test.ts`.
 */

import "fake-indexeddb/auto";
import { HocuspocusProvider, MessageType } from "@hocuspocus/provider";
import type { onMessageParameters } from "@hocuspocus/provider";
import { messageYjsSyncStep2 } from "y-protocols/sync";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageCollabSocket } from "@/features/editor/collab-socket";
import { PageDraftCache } from "@/features/editor/hooks/page-draft-cache";

vi.mock("@/lib/config.ts", () => ({
  getCollaborationUrl: () => "ws://collab",
}));

const sockets: FakeWebSocket[] = [];

/** Records construction only: no test here may open a socket. */
class FakeWebSocket {
  readyState = 0;
  constructor(public url: string) {
    sockets.push(this);
  }
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const USER = "user-1";
const editorOrigin = { key: "y-sync$" };

let pageId: string;
let socket: PageCollabSocket | undefined;
const caches: PageDraftCache[] = [];

async function openCache() {
  const cache = new PageDraftCache(pageId, USER, vi.fn());
  caches.push(cache);
  return { cache, hasCachedDocument: await cache.restore() };
}

/** A previous online visit: the server's content, confirmed in the journal. */
async function syncedOnceOnline() {
  const { cache } = await openCache();
  const server = new Y.Doc();
  server.getXmlFragment("default").insert(0, [new Y.XmlText("server")]);
  const update = Y.encodeStateAsUpdate(server);
  cache.incoming(
    {
      readVarUint: () => messageYjsSyncStep2,
      readVarUint8Array: () => update,
    } as unknown as onMessageParameters["message"],
    MessageType.Sync,
  );
  await sleep(20);
  cache.close();
}

function tokenlessRoom(cache: PageDraftCache) {
  const provider = new HocuspocusProvider({
    name: `page.${pageId}`,
    websocketProvider: socket!,
    document: cache.ydoc,
    token: undefined,
    flushDelay: 10,
  });
  provider.attach();
  const unbind = socket!.bindRoom(provider, () => true, cache);
  return { provider, unbind };
}

function contentOf(cache: PageDraftCache): string {
  return cache.ydoc.getXmlFragment("default").toString();
}

beforeEach(() => {
  pageId = crypto.randomUUID();
  installLocks();
  socket = new PageCollabSocket({
    url: "ws://collab",
    autoConnect: false,
    WebSocketPolyfill: FakeWebSocket as unknown as typeof WebSocket,
  });
});

afterEach(() => {
  caches.splice(0).forEach((cache) => cache.close());
  socket?.destroy();
  sockets.length = 0;
  Reflect.deleteProperty(navigator, "locks");
});

it("refuses a page that never synced here: the draft cache has no document", async () => {
  const { hasCachedDocument } = await openCache();

  expect(hasCachedDocument).toBe(false);
});

it("journals edits under a tokenless provider and restores them after a reload", async () => {
  await syncedOnceOnline();
  const { cache, hasCachedDocument } = await openCache();
  expect(hasCachedDocument).toBe(true);
  const { provider, unbind } = tokenlessRoom(cache);

  cache.ydoc.transact(() => {
    cache.ydoc.getXmlFragment("default").insert(1, [new Y.XmlText(" offline")]);
  }, editorOrigin);
  await sleep(50);

  expect(sockets).toHaveLength(0);
  unbind();
  provider.destroy();
  cache.close();

  const reloaded = await openCache();
  expect(reloaded.hasCachedDocument).toBe(true);
  expect(contentOf(reloaded.cache)).toBe(contentOf(cache));
  expect(contentOf(reloaded.cache)).toContain("offline");
});
