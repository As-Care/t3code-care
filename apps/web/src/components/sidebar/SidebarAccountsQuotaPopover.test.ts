import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_UNIFIED_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  AccountsQuotaPreferencesSchema,
  addMonthsToDateYmd,
  DEFAULT_ACCOUNTS_QUOTA_PREFERENCES,
  isAccountCardExpanded,
  resolveAccountSubscription,
  resolveAccountSwitchModelSelection,
  resolveEffectiveDriverFilter,
  setAccountManualSubscriptionExpiry,
  setAllAccountCardsExpanded,
  toggleAccountCardExpanded,
} from "./SidebarAccountsQuotaPopover";

function makeProviderEntry(input: {
  instanceId: string;
  driver: "antigravity" | "codex";
  models: ReadonlyArray<{ slug: string; name: string; isDefault?: boolean }>;
}) {
  const snapshot = {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      ...(model.isDefault ? { isDefault: true } : {}),
    })),
  } as unknown as ServerProvider;
  return deriveProviderInstanceEntries([snapshot])[0]!;
}

describe("AccountsQuotaPreferences", () => {
  it("defaults every account card to expanded and remembers toggled states", () => {
    expect(isAccountCardExpanded(DEFAULT_ACCOUNTS_QUOTA_PREFERENCES, "local:antigravity")).toBe(
      true,
    );

    const collapsed = toggleAccountCardExpanded(
      DEFAULT_ACCOUNTS_QUOTA_PREFERENCES,
      "local:antigravity",
    );
    expect(isAccountCardExpanded(collapsed, "local:antigravity")).toBe(false);
    expect(isAccountCardExpanded(collapsed, "local:codex")).toBe(true);

    const reexpanded = toggleAccountCardExpanded(collapsed, "local:antigravity");
    expect(isAccountCardExpanded(reexpanded, "local:antigravity")).toBe(true);
  });

  it("collapses and expands all visible account cards at once", () => {
    const keys = ["local:antigravity", "local:codex", "local:sub2api"];
    const collapsedAll = setAllAccountCardsExpanded(
      DEFAULT_ACCOUNTS_QUOTA_PREFERENCES,
      keys,
      false,
    );
    expect(keys.every((key) => !isAccountCardExpanded(collapsedAll, key))).toBe(true);

    const expandedAll = setAllAccountCardsExpanded(collapsedAll, keys, true);
    expect(keys.every((key) => isAccountCardExpanded(expandedAll, key))).toBe(true);
  });

  it("round-trips persisted preferences through JSON schema", () => {
    const codec = Schema.fromJsonString(AccountsQuotaPreferencesSchema);
    const saved = {
      driverFilter: "sub2api" as const,
      sortByRemaining: true,
      showEmail: true,
      viewMode: "list" as const,
      expandedByKey: {
        "local:antigravity": true,
        "local:codex": false,
      },
      subscriptionExpiresAtByKey: {
        "local:antigravity": "2027-03-15",
      },
    };
    const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(saved));
    expect(decoded).toEqual(saved);

    const legacyDecoded = Schema.decodeSync(codec)(
      JSON.stringify({
        driverFilter: "all",
        sortByRemaining: false,
        showEmail: false,
        viewMode: "cards",
        expandedByKey: {},
      }),
    );
    expect(legacyDecoded.subscriptionExpiresAtByKey).toEqual({});
  });

  it("falls back to all when the saved driver filter has no matching accounts", () => {
    expect(
      resolveEffectiveDriverFilter("sub2api", {
        antigravity: 3,
        codex: 2,
        claudeAgent: 0,
        sub2api: 1,
      }),
    ).toBe("sub2api");

    expect(
      resolveEffectiveDriverFilter("sub2api", {
        antigravity: 3,
        codex: 2,
        claudeAgent: 0,
        sub2api: 0,
      }),
    ).toBe("all");
  });
});

describe("resolveAccountSwitchModelSelection", () => {
  const antigravityTarget = makeProviderEntry({
    instanceId: "antigravity_backup",
    driver: "antigravity",
    models: [
      { slug: ANTIGRAVITY_DEFAULT_MODEL, name: "Default" },
      { slug: "gemini-4-neon", name: "Gemini 4 Neon", isDefault: true },
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
    ],
  });

  const codexTarget = makeProviderEntry({
    instanceId: "codex_as",
    driver: "codex",
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isDefault: true },
      { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
    ],
  });

  it("preserves the current model and options when switching between accounts of the same driver", () => {
    const selection = resolveAccountSwitchModelSelection({
      targetEntry: antigravityTarget,
      settings: DEFAULT_UNIFIED_SETTINGS,
      currentDriver: ProviderDriverKind.make("antigravity"),
      currentSelection: {
        instanceId: ProviderInstanceId.make("antigravity_main"),
        model: "claude-opus-4-6",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      stickySelectionForTarget: {
        instanceId: antigravityTarget.instanceId,
        model: "gemini-4-neon",
      },
    });

    expect(selection).toEqual({
      instanceId: antigravityTarget.instanceId,
      model: "claude-opus-4-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("uses the target account's sticky model and options when switching across drivers", () => {
    const selection = resolveAccountSwitchModelSelection({
      targetEntry: codexTarget,
      settings: DEFAULT_UNIFIED_SETTINGS,
      currentDriver: ProviderDriverKind.make("antigravity"),
      currentSelection: {
        instanceId: ProviderInstanceId.make("antigravity_main"),
        model: "gemini-4-neon",
      },
      stickySelectionForTarget: {
        instanceId: codexTarget.instanceId,
        model: "gpt-5.4-mini",
      },
      stickyOptionsByModel: {
        "gpt-5.4-mini": [{ id: "reasoningEffort", value: "medium" }],
      },
    });

    expect(selection).toEqual({
      instanceId: codexTarget.instanceId,
      model: "gpt-5.4-mini",
      options: [{ id: "reasoningEffort", value: "medium" }],
    });
  });

  it("skips the Antigravity default placeholder and falls back to the first real default model", () => {
    const selection = resolveAccountSwitchModelSelection({
      targetEntry: antigravityTarget,
      settings: DEFAULT_UNIFIED_SETTINGS,
      currentDriver: ProviderDriverKind.make("antigravity"),
      currentSelection: {
        instanceId: ProviderInstanceId.make("antigravity_main"),
        model: ANTIGRAVITY_DEFAULT_MODEL,
      },
    });

    expect(selection).toEqual({
      instanceId: antigravityTarget.instanceId,
      model: "gemini-4-neon",
    });
  });
});

describe("resolveAccountSubscription", () => {
  const now = Date.parse("2026-12-17T08:00:00.000Z");

  it("reads auto-detected Codex subscription cycle and classifies expiring soon", () => {
    const resolved = resolveAccountSubscription({
      provider: {
        auth: {
          status: "authenticated",
          subscriptionActiveStart: "2026-11-21T14:15:00.000Z",
          subscriptionExpiresAt: "2026-12-21T14:15:00.000Z",
        },
        usageLimits: undefined,
      },
      manualExpiresAt: null,
      now,
    });

    expect(resolved).not.toBeNull();
    expect(resolved?.source).toBe("auto");
    expect(resolved?.status).toBe("expiring");
    expect(resolved?.remainingDays).toBe(5);
    expect(resolved?.remainingFraction).toBeCloseTo(4.26 / 30, 2);
  });

  it("falls back to Sub2API expiresAt and lets manual overrides take precedence", () => {
    const sub2apiProvider = {
      auth: { status: "authenticated" as const },
      usageLimits: {
        checkedAt: "2026-12-17T08:00:00.000Z",
        windows: [],
        sub2api: { expiresAt: "2027-01-17T08:00:00.000Z" },
      },
    };
    const auto = resolveAccountSubscription({
      provider: sub2apiProvider,
      manualExpiresAt: null,
      now,
    });
    expect(auto?.source).toBe("auto");
    expect(auto?.status).toBe("healthy");

    const manual = resolveAccountSubscription({
      provider: sub2apiProvider,
      manualExpiresAt: "2026-12-10",
      now,
    });
    expect(manual?.source).toBe("manual");
    expect(manual?.status).toBe("expired");
    expect(manual?.autoExpiresAt).toBe("2027-01-17T08:00:00.000Z");
  });

  it("updates and clears manual expiry dates and clamps month-end presets", () => {
    const withExpiry = setAccountManualSubscriptionExpiry(
      DEFAULT_ACCOUNTS_QUOTA_PREFERENCES,
      "local:antigravity",
      "2027-02-28",
    );
    expect(withExpiry.subscriptionExpiresAtByKey["local:antigravity"]).toBe("2027-02-28");

    const cleared = setAccountManualSubscriptionExpiry(withExpiry, "local:antigravity", null);
    expect(cleared.subscriptionExpiresAtByKey["local:antigravity"]).toBeUndefined();

    expect(addMonthsToDateYmd(Date.UTC(2026, 0, 31, 12, 0, 0), 1)).toBe("2026-02-28");
    expect(addMonthsToDateYmd(Date.UTC(2026, 11, 17, 12, 0, 0), 12)).toBe("2027-12-17");
  });
});
