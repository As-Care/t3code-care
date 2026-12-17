import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

import { quotaIdentity } from "./quotaProtectionPolicy.ts";
import {
  collectWarmupTargets,
  needsFiveHourWindowWarmup,
  selectWarmupModel,
} from "./quotaWindowWarmupPolicy.ts";

const NOW = Date.parse("2026-12-17T10:00:00.000Z");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("antigravity_test"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    version: "1.5.32",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: "2026-12-17T10:00:00.000Z",
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      {
        slug: "gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-12-17T10:00:00.000Z",
      windows: [
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 24,
          resetsAt: "2026-12-17T13:35:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: 99,
          resetsAt: "2026-12-21T09:00:00.000Z",
          windowDurationMins: 10_080,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude / GPT · 5-hour",
          usedPercent: 0,
          windowDurationMins: 300,
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude / GPT · Weekly",
          usedPercent: 50,
          resetsAt: "2026-12-22T10:00:00.000Z",
          windowDurationMins: 10_080,
        },
      ],
    },
    ...overrides,
  };
}

describe("quotaWindowWarmupPolicy", () => {
  it("targets only unstarted 5-hour pools and picks the lightest matching model", () => {
    const provider = makeProvider();
    const targets = collectWarmupTargets(provider, NOW);
    expect(targets).toEqual([
      {
        instanceId: provider.instanceId,
        driver: "antigravity",
        accountKey: quotaIdentity(provider),
        windowId: "3p-5h",
        model: "claude-sonnet-4-6",
      },
    ]);
  });

  it("collects both pools independently when both Antigravity 5h buckets are untouched", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude / GPT · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(collectWarmupTargets(provider, NOW).map((t) => [t.windowId, t.model])).toEqual([
      ["gemini-5h", "gemini-3.8-flash"],
      ["3p-5h", "claude-sonnet-4-6"],
    ]);
  });

  it("skips a 5-hour pool when the corresponding weekly pool is exhausted", () => {
    const provider = makeProvider({
      usageLimits: {
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 100,
            resetsAt: "2026-12-21T09:00:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    });
    expect(collectWarmupTargets(provider, NOW)).toEqual([]);
  });

  it("detects Codex rolling untouched 5-hour windows while ignoring already-running countdowns", () => {
    const checkedAtMs = NOW;
    const codexDriver = ProviderDriverKind.make("codex");
    expect(
      needsFiveHourWindowWarmup({
        driver: codexDriver,
        window: {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 0,
          resetsAt: "2026-12-17T15:00:00.000Z",
          windowDurationMins: 300,
        },
        checkedAtMs,
        nowMs: NOW,
      }),
    ).toBe(true);

    expect(
      needsFiveHourWindowWarmup({
        driver: codexDriver,
        window: {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent: 0,
          resetsAt: "2026-12-17T14:00:00.000Z",
          windowDurationMins: 300,
        },
        checkedAtMs,
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it("skips weekly-only and relay providers without 5-hour windows", () => {
    const weeklyOnlyCodex = makeProvider({
      instanceId: ProviderInstanceId.make("codex_pro"),
      driver: ProviderDriverKind.make("codex"),
      models: [
        {
          slug: "gpt-6.3-astra",
          name: "GPT-6.3 Astra",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 19,
            resetsAt: "2026-12-22T10:00:00.000Z",
            windowDurationMins: 10_080,
          },
        ],
      },
    });
    expect(collectWarmupTargets(weeklyOnlyCodex, NOW)).toEqual([]);
  });

  it("prefers lightweight models such as haiku/mini/flash over opus/default heavy models", () => {
    const claude = makeProvider({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Opus",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
        { slug: "claude-haiku-4-5", name: "Haiku", isCustom: false, capabilities: null },
        { slug: "claude-sonnet-4-6", name: "Sonnet", isCustom: false, capabilities: null },
      ],
      usageLimits: {
        checkedAt: "2026-12-17T10:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ],
      },
    });
    expect(selectWarmupModel(claude, claude.usageLimits!.windows[0]!, NOW)).toBe(
      "claude-haiku-4-5",
    );
  });
});
