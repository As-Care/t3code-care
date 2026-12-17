import { describe, expect, it, vi } from "vite-plus/test";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";

import {
  awaitRefreshWithMinimumSpin,
  computeResetProgressPercent,
  computeResetRemainingPercent,
  contextBottomBarToneClass,
  formatCompactResetCountdown,
  MIN_REFRESH_SPIN_MS,
} from "./ComposerContextPrismPill";

describe("awaitRefreshWithMinimumSpin", () => {
  it("holds fast refreshes until the minimum spin duration elapses", async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const promise = awaitRefreshWithMinimumSpin(Promise.resolve("ok"), {
        reducedMotion: false,
      }).then((result) => {
        settled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(MIN_REFRESH_SPIN_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(promise).resolves.toEqual({ status: "fulfilled", value: "ok" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not delay slow refreshes or reject when the request fails", async () => {
    vi.useFakeTimers();
    try {
      let resolveSlow: (value: string) => void = () => {};
      const slowRequest = new Promise<string>((resolve) => {
        resolveSlow = resolve;
      });
      let slowSettled = false;
      const slowPromise = awaitRefreshWithMinimumSpin(slowRequest, {
        reducedMotion: false,
      }).then((result) => {
        slowSettled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(MIN_REFRESH_SPIN_MS + 200);
      expect(slowSettled).toBe(false);

      resolveSlow("done");
      await expect(slowPromise).resolves.toEqual({ status: "fulfilled", value: "done" });
      expect(slowSettled).toBe(true);

      const error = new Error("boom");
      const failedPromise = awaitRefreshWithMinimumSpin(Promise.reject(error), {
        reducedMotion: false,
      });
      await vi.advanceTimersByTimeAsync(MIN_REFRESH_SPIN_MS);
      await expect(failedPromise).resolves.toEqual({ status: "rejected", reason: error });
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the minimum spin delay when reduced motion is enabled", async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const promise = awaitRefreshWithMinimumSpin(Promise.resolve("ok"), {
        reducedMotion: true,
      }).then((result) => {
        settled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      await expect(promise).resolves.toEqual({ status: "fulfilled", value: "ok" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("formatCompactResetCountdown", () => {
  it("formats sub-hour, hour+minute, and day+hour countdowns compactly", () => {
    expect(formatCompactResetCountdown(0)).toBeNull();
    expect(formatCompactResetCountdown(-5_000)).toBeNull();
    expect(formatCompactResetCountdown(15_000)).toBe("1m");
    expect(formatCompactResetCountdown(45 * 60_000)).toBe("45m");
    expect(formatCompactResetCountdown((2 * 60 + 15) * 60_000)).toBe("2h15m");
    expect(formatCompactResetCountdown(5 * 60 * 60_000)).toBe("5h");
    expect(formatCompactResetCountdown((3 * 24 + 4) * 60 * 60_000)).toBe("3d4h");
    expect(formatCompactResetCountdown(7 * 24 * 60 * 60_000)).toBe("7d");
  });
});

describe("computeResetProgressPercent", () => {
  const now = Date.parse("2026-12-16T10:00:00.000Z");

  const makeWindow = (
    overrides: Partial<ServerProviderUsageWindow>,
  ): ServerProviderUsageWindow => ({
    id: "session",
    kind: "session",
    label: "5h",
    usedPercent: 59,
    ...overrides,
  });

  it("computes elapsed percentage from explicit duration or inferred window kind", () => {
    expect(
      computeResetProgressPercent(
        makeWindow({ resetsAt: "2026-12-16T12:15:00.000Z" }), // 2h15m left of 5h -> 55% elapsed
        now,
      ),
    ).toBe(55);

    expect(
      computeResetProgressPercent(
        makeWindow({
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          resetsAt: "2026-12-19T22:00:00.000Z", // 3.5d left of 7d -> 50% elapsed
        }),
        now,
      ),
    ).toBe(50);

    expect(
      computeResetProgressPercent(
        makeWindow({
          windowDurationMins: 120,
          resetsAt: "2026-12-16T10:30:00.000Z", // 30m left of 120m -> 75% elapsed
        }),
        now,
      ),
    ).toBe(75);
  });

  it("clamps boundaries and returns null when reset time or duration is unavailable", () => {
    expect(computeResetProgressPercent(null, now)).toBeNull();
    expect(computeResetProgressPercent(makeWindow({}), now)).toBeNull();
    expect(
      computeResetProgressPercent(
        makeWindow({ kind: "other", label: "Custom pool", resetsAt: "2026-12-16T12:00:00.000Z" }),
        now,
      ),
    ).toBeNull();
    expect(
      computeResetProgressPercent(makeWindow({ resetsAt: "2026-12-16T09:59:00.000Z" }), now),
    ).toBe(100);
  });

  it("converts elapsed reset progress into remaining countdown percentage", () => {
    expect(computeResetRemainingPercent(null)).toBeNull();
    expect(computeResetRemainingPercent(0)).toBe(100);
    expect(computeResetRemainingPercent(73)).toBe(27);
    expect(computeResetRemainingPercent(100)).toBe(0);
    expect(computeResetRemainingPercent(120)).toBe(0);
    expect(computeResetRemainingPercent(-10)).toBe(100);
  });
});

describe("contextBottomBarToneClass", () => {
  it("stays neutral below 50% and shifts across soft translucent warning tiers from 50% up", () => {
    expect(contextBottomBarToneClass(0)).toBe("bg-muted-foreground/30");
    expect(contextBottomBarToneClass(49)).toBe("bg-muted-foreground/30");
    expect(contextBottomBarToneClass(50)).toBe("bg-info/35");
    expect(contextBottomBarToneClass(69)).toBe("bg-info/35");
    expect(contextBottomBarToneClass(70)).toBe("bg-warning/45");
    expect(contextBottomBarToneClass(84)).toBe("bg-warning/45");
    expect(contextBottomBarToneClass(85)).toBe("bg-error/50");
    expect(contextBottomBarToneClass(100)).toBe("bg-error/50");
  });
});
