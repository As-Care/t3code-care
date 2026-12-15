import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 55 },
        { ...weekly, observedAt: checkedAt },
      ],
    });
    const late = applyUsageLimitsUpdate({
      previous: next,
      checkedAt: "2026-09-03T12:00:03.000Z",
      update: {
        windows: [
          { ...session, usedPercent: 20 },
          { ...weekly, usedPercent: 45 },
        ],
      },
    });
    expect(late?.windows).toEqual([
      { ...session, usedPercent: 55 },
      { ...weekly, usedPercent: 45, observedAt: "2026-09-03T12:00:03.000Z" },
    ]);
    const reset = applyUsageLimitsUpdate({
      previous: next,
      checkedAt: "2026-09-03T14:01:00.000Z",
      update: { windows: [{ ...session, usedPercent: 1, resetsAt: "2026-09-03T19:00:00.000Z" }] },
    });
    expect(
      applyUsageLimitsUpdate({
        previous: reset,
        checkedAt: "2026-09-03T14:02:00.000Z",
        update: { windows: [{ ...session, usedPercent: 99 }] },
      }),
    ).toBe(reset);
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const retained = resolveUsageLimitsAfterProbe({ published, probed: failed });
    expect(retained).toEqual({ ...published, probeFailedAt: failed.checkedAt });
    const confirmed = applyUsageLimitsUpdate({
      previous: retained,
      update: { windows: [weekly] },
      checkedAt: "2026-09-03T12:00:10.000Z",
    });
    expect(confirmed?.windows).toEqual([{ ...session, observedAt: checkedAt }, weekly]);
    expect(confirmed?.checkedAt).toBe("2026-09-03T12:00:10.000Z");
    expect(
      applyUsageLimitsUpdate({
        previous: confirmed,
        update: { windows: [weekly] },
        checkedAt: "2026-09-03T12:00:11.000Z",
      }),
    ).toBe(confirmed);
    const native = applyUsageLimitsUpdate({
      previous: retained,
      update: { windows: [{ ...weekly, usedPercent: 47 }] },
      checkedAt: "2026-09-03T12:00:10.000Z",
    });
    expect(native?.probeFailedAt).toBe(checkedAt);
    expect(native?.windows[0]?.observedAt).toBe(checkedAt);
    const recovery = resolveUsageLimitsAfterProbe({
      published: native,
      probed: { ...published, checkedAt: "2026-09-03T12:00:06.000Z" },
    });
    expect(recovery?.windows).toEqual([
      { ...session, observedAt: "2026-09-03T12:00:06.000Z" },
      { ...weekly, usedPercent: 47 },
    ]);
    expect(recovery?.probeFailedAt).toBeUndefined();
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
