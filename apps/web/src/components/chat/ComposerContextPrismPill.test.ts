import { describe, expect, it, vi } from "vite-plus/test";

import { awaitRefreshWithMinimumSpin, MIN_REFRESH_SPIN_MS } from "./ComposerContextPrismPill";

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
