import { describe, expect, it, vi } from "vitest";
import {
  resyncPage,
  type ResyncPageDeps,
  type ResyncSession,
  type ResyncSessionSample,
  type ResyncTarget,
} from "./resync-page";

const TARGET: ResyncTarget = { pageId: "page-1", userId: "user-1", legacy: false };

const HEALTHY: ResyncSessionSample = {
  connected: true,
  synced: true,
  settled: true,
  pending: false,
  readOnly: false,
  refused: false,
  authenticationFailed: false,
  storageFailed: false,
};

const DISCONNECTED: ResyncSessionSample = {
  ...HEALTHY,
  connected: false,
  synced: false,
  settled: false,
  pending: true,
};

/**
 * A session that yields a scripted sequence of samples, holding the last one
 * forever, plus a virtual clock advanced by every `wait`.
 */
function harness(
  samples: ResyncSessionSample[],
  overrides: Partial<ResyncPageDeps> = {},
  journalHasDrafts = false,
) {
  let index = 0;
  let clock = 0;
  const destroy = vi.fn();
  const session: ResyncSession = {
    sample: () => samples[Math.min(index++, samples.length - 1)],
    journalHasDrafts: async () => journalHasDrafts,
    destroy,
  };
  const deps: ResyncPageDeps = {
    openSession: vi.fn(async () => session),
    getToken: vi.fn(async () => "token"),
    isTokenExpired: () => false,
    shouldAbort: () => false,
    wait: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 1_000,
    pollMs: 100,
    ...overrides,
  };
  return { deps, destroy, session };
}

describe("resyncPage", () => {
  it("reports success once every draft was acknowledged and the journal is empty", async () => {
    const { deps } = harness([DISCONNECTED, { ...HEALTHY, pending: true }, HEALTHY]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "synced" });
  });

  it("asks for a token for the journal's user", async () => {
    const { deps } = harness([HEALTHY]);

    await resyncPage(TARGET, deps);

    expect(deps.getToken).toHaveBeenCalledWith("user-1");
    expect(deps.openSession).toHaveBeenCalledWith(TARGET, "token");
  });

  it("does not call it success before adopted drafts have been replayed", async () => {
    // Held to the timeout: a handshake that completes before the authenticated
    // replay has run would read "nothing pending" with drafts still on disk.
    const { deps } = harness([{ ...HEALTHY, settled: false }]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "no-ack",
    });
  });

  it("reports held when the journal still holds drafts this session could not claim", async () => {
    const { deps } = harness([HEALTHY], {}, true);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "held" });
  });

  it("reports blocked on a read-only authentication", async () => {
    const { deps } = harness([{ ...DISCONNECTED, connected: true, readOnly: true }]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });
  });

  it("reports blocked when the server refuses a write", async () => {
    const { deps } = harness([{ ...HEALTHY, pending: true, refused: true }]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "blocked",
      reason: "not-accepted",
    });
  });

  it("reports retry — not blocked — when a live connection never acknowledges", async () => {
    // The server answers every write explicitly; silence is not a refusal.
    const { deps } = harness([{ ...HEALTHY, pending: true }]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "no-ack",
    });
  });

  it("reports retry — not blocked — when the handshake never happened", async () => {
    const { deps } = harness([DISCONNECTED]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "no-handshake",
    });
  });

  it("reports retry — not blocked — when the connection died after the handshake", async () => {
    const { deps } = harness([{ ...HEALTHY, pending: true }, DISCONNECTED]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "connection-lost",
    });
  });

  it("reports retry when the draft cache cannot write", async () => {
    const { deps } = harness([{ ...HEALTHY, pending: true, storageFailed: true }]);

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "session-failed",
    });
  });

  it("reports blocked when authentication fails with a token that is still valid", async () => {
    const { deps } = harness([{ ...DISCONNECTED, authenticationFailed: true }], {
      isTokenExpired: () => false,
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "blocked",
      reason: "no-access",
    });
  });

  it("reports retry when authentication fails with an expired token", async () => {
    const { deps } = harness([{ ...DISCONNECTED, authenticationFailed: true }], {
      isTokenExpired: () => true,
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "no-token",
    });
  });

  it("retries rather than blocking when no token can be obtained", async () => {
    const { deps, destroy } = harness([HEALTHY], {
      getToken: async () => undefined,
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "no-token",
    });
    expect(destroy).not.toHaveBeenCalled();
    expect(deps.openSession).not.toHaveBeenCalled();
  });

  it("retries when the session cannot be constructed", async () => {
    const { deps } = harness([HEALTHY], {
      openSession: async () => {
        throw new Error("no journal");
      },
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({
      status: "retry",
      reason: "session-failed",
    });
  });

  it("stands down when the session refused to open because the editor took the page", async () => {
    let editorOpen = false;
    const { deps } = harness([HEALTHY], {
      shouldAbort: () => editorOpen,
      openSession: async () => {
        editorOpen = true;
        throw new Error("aborted");
      },
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "aborted" });
  });

  it("stands down before opening anything when the editor already owns the page", async () => {
    const { deps, destroy } = harness([HEALTHY], {
      shouldAbort: () => true,
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "aborted" });
    expect(deps.openSession).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });

  it("stands down mid-flight when the editor takes the document", async () => {
    let polls = 0;
    const { deps, destroy } = harness([DISCONNECTED], {
      shouldAbort: () => polls++ > 1,
    });

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "aborted" });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("destroys the session on every terminating path", async () => {
    for (const samples of [
      [HEALTHY],
      [{ ...HEALTHY, pending: true }],
      [{ ...HEALTHY, readOnly: true }],
      [DISCONNECTED],
      [{ ...DISCONNECTED, authenticationFailed: true }],
    ]) {
      const { deps, destroy } = harness(samples);
      await resyncPage(TARGET, deps);
      expect(destroy).toHaveBeenCalledOnce();
    }
  });

  it("survives a session whose teardown throws", async () => {
    const { deps, session } = harness([HEALTHY]);
    session.destroy = () => {
      throw new Error("already closed");
    };

    await expect(resyncPage(TARGET, deps)).resolves.toEqual({ status: "synced" });
  });
});
