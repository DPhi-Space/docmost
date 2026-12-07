import { describe, expect, it } from "vitest";
import {
  canEditWithoutConnection,
  type OfflineEditGateInput,
} from "./offline-edit-gate";

/**
 * The safety invariant, enumerated rather than sampled: the property that
 * matters is that fifteen of the sixteen combinations refuse.
 *
 * - `hasCachedDocument: false` — a page whose draft cache holds neither synced
 *   content nor the synced-empty marker has never synced here for this user,
 *   and is never editable;
 * - `offlineDataIsOurs: false` — a browser holding a previous user's preserved
 *   data must not open it in a live editor for whoever signed in next;
 * - `isOnline: true` — an online session takes upstream's path, switch or not.
 */
const ALL = [false, true];

function everyCombination(): OfflineEditGateInput[] {
  const rows: OfflineEditGateInput[] = [];
  for (const featureEnabled of ALL)
    for (const hasCachedDocument of ALL)
      for (const offlineDataIsOurs of ALL)
        for (const isOnline of ALL)
          rows.push({ featureEnabled, hasCachedDocument, offlineDataIsOurs, isOnline });
  return rows;
}

const PERMITTED: OfflineEditGateInput = {
  featureEnabled: true,
  hasCachedDocument: true,
  offlineDataIsOurs: true,
  isOnline: false,
};

describe("canEditWithoutConnection", () => {
  it("enumerates sixteen combinations", () => {
    expect(everyCombination()).toHaveLength(16);
  });

  it("permits exactly one of them", () => {
    expect(everyCombination().filter(canEditWithoutConnection)).toEqual([
      PERMITTED,
    ]);
  });

  it.each([
    ["the switch is off", { featureEnabled: false }],
    ["the page has no cached document", { hasCachedDocument: false }],
    [
      "the offline data on this disk is not provably the signed-in user's",
      { offlineDataIsOurs: false },
    ],
    ["the server is reachable", { isOnline: true }],
  ])("refuses when %s, with everything else in its favour", (_why, override) => {
    expect(canEditWithoutConnection({ ...PERMITTED, ...override })).toBe(false);
  });
});
