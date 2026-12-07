import { describe, expect, it, vi } from "vitest";
import { performLogoutExit } from "./logout-exit";
import type { StorageLike } from "./session-expiry";
import { OFFLINE_DATA_OWNER_KEY } from "./owner-hint";

describe("performLogoutExit", () => {
  it("runs server logout, cleanup, then navigation, in order", async () => {
    const order: string[] = [];
    await performLogoutExit({
      serverLogout: async () => {
        order.push("server");
      },
      clearOfflineData: async () => {
        order.push("clear");
      },
      navigateToLogin: () => order.push("navigate"),
    });
    expect(order).toEqual(["server", "clear", "navigate"]);
  });

  it("BUG 2 regression: an offline logout (transport failure) still clears and navigates", async () => {
    const clearOfflineData = vi.fn(async () => {});
    const navigateToLogin = vi.fn();
    await performLogoutExit({
      serverLogout: async () => {
        // What axios produces when POST /api/auth/logout cannot reach the
        // server — the exact failure that used to wedge the app.
        throw Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });
      },
      clearOfflineData,
      navigateToLogin,
    });
    expect(clearOfflineData).toHaveBeenCalledTimes(1);
    expect(navigateToLogin).toHaveBeenCalledTimes(1);
  });

  it("navigates even when the cleanup itself throws", async () => {
    const navigateToLogin = vi.fn();
    await performLogoutExit({
      serverLogout: async () => {},
      clearOfflineData: async () => {
        throw new Error("IndexedDB is gone");
      },
      navigateToLogin,
    });
    expect(navigateToLogin).toHaveBeenCalledTimes(1);
  });

  it("never rejects, whatever the dependencies do", async () => {
    await expect(
      performLogoutExit({
        serverLogout: async () => {
          throw new Error("boom");
        },
        clearOfflineData: async () => {
          throw new Error("boom");
        },
        navigateToLogin: () => {
          /* navigation itself is fire-and-forget */
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("still calls the server first when it succeeds (session revoked before local teardown)", async () => {
    const order: string[] = [];
    const serverLogout = vi.fn(async () => {
      order.push("server");
    });
    await performLogoutExit({
      serverLogout,
      clearOfflineData: async () => {
        order.push("clear");
      },
      navigateToLogin: () => order.push("navigate"),
    });
    expect(serverLogout).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe("server");
  });

  it("tells the navigation the server logout succeeded", async () => {
    const navigateToLogin = vi.fn();
    await performLogoutExit({
      serverLogout: async () => {},
      clearOfflineData: async () => {},
      navigateToLogin,
    });
    expect(navigateToLogin).toHaveBeenCalledWith(true);
  });

  it("tells the navigation an offline logout failed, so it stays on an offline-safe page", async () => {
    const navigateToLogin = vi.fn();
    await performLogoutExit({
      serverLogout: async () => {
        throw Object.assign(new Error("Network Error"), {
          code: "ERR_NETWORK",
        });
      },
      clearOfflineData: async () => {},
      navigateToLogin,
    });
    expect(navigateToLogin).toHaveBeenCalledWith(false);
  });

  it("keeps a 401 on the logout request from running the session-expiry path", async () => {
    // Fresh modules: the flag is never reset within a document.
    vi.resetModules();
    const { isExplicitLogoutInProgress, performLogoutExit } = await import(
      "./logout-exit"
    );
    const { clearOfflineDataOnSessionExpiry, readPendingRecovery } = await import(
      "./session-expiry"
    );
    const map = new Map([[OFFLINE_DATA_OWNER_KEY, "user-1"]]);
    const storage: StorageLike = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
    const expiryCleared = vi.fn(async () => {});
    const logoutCleared = vi.fn(async () => {});
    const navigateToLogin = vi.fn();
    expect(isExplicitLogoutInProgress()).toBe(false);

    await performLogoutExit({
      serverLogout: async () => {
        // What the axios 401 interceptor starts before the request rejects.
        await clearOfflineDataOnSessionExpiry({
          readDirtyPages: async () => ({
            readable: true,
            records: [{ pageId: "p1", dirtySince: 1, updatedAt: 1 }],
          }),
          readUploadOutbox: async () => ({ readable: true, records: [] }),
          setOfflineDataOwner: async () => true,
          clearOfflineData: expiryCleared,
          storage,
        });
        throw Object.assign(new Error("Unauthorized"), { status: 401 });
      },
      clearOfflineData: logoutCleared,
      navigateToLogin,
    });

    expect(isExplicitLogoutInProgress()).toBe(true);
    expect(expiryCleared).not.toHaveBeenCalled();
    expect(readPendingRecovery(storage)).toBeNull();
    expect(logoutCleared).toHaveBeenCalledTimes(1);
    expect(navigateToLogin).toHaveBeenCalledWith(false);
  });
});
