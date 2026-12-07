import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The user ownership was settled for, or null while it is not "ours". */
let ownerId: string | null = null;
vi.mock("./data-ownership", () => ({
  useOfflineDataOwnerId: () => ownerId,
}));

import { useMountCollabRoomOffline } from "./offline-edit-gate";
import { getOpenPage, resetOpenPageForTests } from "./open-page-registry";
import {
  OFFLINE_EDITING_STORAGE_KEY,
  setOfflineEditingEnabled,
} from "./offline-editing-settings";
import {
  resetOfflineEditStateForTests,
  useOfflineEditState,
} from "./offline-edit-state";
import { useOnlineStatus } from "./online-state";

/** `navigator.onLine === false` is a live veto on the reachability verdict. */
function setOnline(online: boolean) {
  Object.defineProperty(window.navigator, "onLine", {
    value: online,
    configurable: true,
  });
}

interface Props {
  pageId: string;
  hasCachedDocument: boolean | undefined;
  userId?: string;
}

function mount(
  pageId: string,
  hasCachedDocument: boolean | undefined,
  userId: string | undefined = "alice",
) {
  return renderHook(
    (props: Props) => ({
      mount: useMountCollabRoomOffline(
        props.pageId,
        props.hasCachedDocument,
        props.userId,
      ),
      active: useOfflineEditState().offlineEditingActive,
      online: useOnlineStatus(),
    }),
    { initialProps: { pageId, hasCachedDocument, userId } as Props },
  );
}

function offlineWithEverythingInFavour() {
  ownerId = "alice";
  setOfflineEditingEnabled(true);
  setOnline(false);
}

beforeEach(() => {
  ownerId = null;
  localStorage.removeItem(OFFLINE_EDITING_STORAGE_KEY);
  resetOpenPageForTests();
  resetOfflineEditStateForTests();
  setOnline(true);
});
afterEach(() => setOnline(true));

describe("useMountCollabRoomOffline", () => {
  it("mounts the room for a cached page while the server is unreachable", () => {
    offlineWithEverythingInFavour();

    const { result } = mount("page-1", true);

    expect(result.current).toMatchObject({ mount: true, active: true, online: false });
  });

  it("never mounts the room early while the switch is off", () => {
    offlineWithEverythingInFavour();
    setOfflineEditingEnabled(false);

    const { result } = mount("page-1", true);

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("does not mount the room early for a reachable server", () => {
    offlineWithEverythingInFavour();
    setOnline(true);

    const { result } = mount("page-1", true);

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("waits for ownership of the offline data to be settled", () => {
    offlineWithEverythingInFavour();
    ownerId = null;

    const { result } = mount("page-1", true);

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("does not mount the room for an editor user other than the settled owner", () => {
    // A restored, persisted previous account: the editor would open that
    // user's draft database while ownership was settled for someone else.
    offlineWithEverythingInFavour();

    const { result } = mount("page-1", true, "bob");

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("does not mount the room without an editor user", () => {
    offlineWithEverythingInFavour();

    const { result } = renderHook(() =>
      useMountCollabRoomOffline("page-1", true, undefined),
    );

    expect(result.current).toBe(false);
  });

  it("does not report offline editing without an editor user", () => {
    offlineWithEverythingInFavour();

    const { result } = mount("page-1", true, "");

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("drops a latched mount when the editor user stops matching the owner", () => {
    offlineWithEverythingInFavour();
    const { result, rerender } = mount("page-1", true);
    expect(result.current.mount).toBe(true);

    rerender({ pageId: "page-1", hasCachedDocument: true, userId: "bob" });

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it.each([
    ["has no cached document", false],
    ["is still restoring its draft cache", undefined],
  ])("does not mount the room for a page that %s", (_why, hasCachedDocument) => {
    offlineWithEverythingInFavour();

    const { result } = mount("never-synced", hasCachedDocument);

    expect(result.current).toMatchObject({ mount: false, active: false });
  });

  it("mounts once the draft cache reports a document", () => {
    offlineWithEverythingInFavour();
    const { result, rerender } = mount("page-1", undefined);
    expect(result.current.mount).toBe(false);

    rerender({ pageId: "page-1", hasCachedDocument: true, userId: "alice" });

    expect(result.current.mount).toBe(true);
  });

  it("stays mounted once the server is back, until the page unmounts", () => {
    offlineWithEverythingInFavour();
    const { result, rerender, unmount } = mount("page-1", true);
    expect(result.current.mount).toBe(true);

    setOnline(true);
    rerender({ pageId: "page-1", hasCachedDocument: true, userId: "alice" });

    expect(result.current).toMatchObject({ mount: true, active: false, online: true });
    unmount();
  });

  it("clears the offline-editing state when the page unmounts", () => {
    offlineWithEverythingInFavour();
    const { unmount } = mount("page-1", true);
    const observer = renderHook(() => useOfflineEditState().offlineEditingActive);
    expect(observer.result.current).toBe(true);

    unmount();
    observer.rerender();

    expect(observer.result.current).toBe(false);
  });
});

describe("useMountCollabRoomOffline — open-document claim", () => {
  it("claims the page on screen, switch or no switch", () => {
    const { unmount } = mount("page-1", false);

    expect(getOpenPage()).toBe("page-1");
    unmount();
    expect(getOpenPage()).toBeNull();
  });
});
