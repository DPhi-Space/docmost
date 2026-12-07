import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import {
  OFFLINE_DATA_OWNER_KEY,
  PENDING_RECOVERY_KEY,
  resetSessionExpiryForTests,
  resumeSessionExpiry,
  SESSION_EXPIRY_PENDING_KEY,
} from "./session-expiry";
import { UnsyncedRecoveryNotice } from "./unsynced-recovery-notice";

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./draft-journals", () => ({
  listPagesWithDrafts: vi.fn(async () => []),
}));

describe("UnsyncedRecoveryNotice", () => {
  beforeEach(() => resetSessionExpiryForTests());
  afterEach(() => {
    for (const key of [
      OFFLINE_DATA_OWNER_KEY,
      PENDING_RECOVERY_KEY,
      SESSION_EXPIRY_PENDING_KEY,
    ])
      localStorage.removeItem(key);
  });

  it("appears when the resumed cleanup writes the notice after the page rendered", async () => {
    localStorage.setItem(OFFLINE_DATA_OWNER_KEY, "user-1");
    localStorage.setItem(SESSION_EXPIRY_PENDING_KEY, "1");

    render(
      <MantineProvider>
        <UnsyncedRecoveryNotice />
      </MantineProvider>,
    );
    expect(screen.queryByRole("status")).toBeNull();

    await act(() =>
      resumeSessionExpiry({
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
        setOfflineDataOwner: async () => true,
        clearOfflineData: async () => {},
      }),
    );

    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByText("Policy")).toBeTruthy();
  });
});
