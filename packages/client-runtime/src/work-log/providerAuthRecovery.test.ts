import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  PROVIDER_SESSION_OPEN_FAILURE_ERROR_CODE,
  PROVIDER_SIGN_IN_REQUIRED_ERROR_CODE,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  WORKSPACE_MISSING_ERROR_CODE,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import {
  isProviderSessionAuthRecoveryError,
  resolveErrorProviderInstanceId,
} from "./providerAuthRecovery.ts";

const now = DateTime.makeUnsafe("2026-04-01T00:00:00.000Z");

function makeErrorItem(overrides?: {
  readonly title?: string | null;
  readonly runId?: RunId | null;
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly failureClass?: Extract<
    OrchestrationV2TurnItem,
    { readonly type: "error" }
  >["failure"]["class"];
  readonly code?: string | null;
  readonly message?: string;
}): Extract<OrchestrationV2TurnItem, { readonly type: "error" }> {
  return {
    type: "error",
    id: TurnItemId.make("turn-item-1"),
    threadId: ThreadId.make("thread-1"),
    runId: overrides?.runId === undefined ? RunId.make("run-1") : overrides.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: overrides?.status ?? "failed",
    title: overrides?.title === undefined ? "Provider session failed to open" : overrides.title,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
    failure: {
      class: overrides?.failureClass ?? "provider_error",
      message:
        overrides?.message ??
        "Failed to open antigravity provider session provider-session:provider-instance:antigravity:thread:abc:123.",
      code: overrides?.code === undefined ? null : overrides.code,
      retryable: false,
    },
  };
}

describe("providerAuthRecovery", () => {
  it("detects persisted and coded session-open and auth errors", () => {
    expect(isProviderSessionAuthRecoveryError(makeErrorItem())).toBe(true);
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({ title: "Provider error", code: PROVIDER_SIGN_IN_REQUIRED_ERROR_CODE }),
      ),
    ).toBe(true);
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({ title: "Provider error", code: PROVIDER_SESSION_OPEN_FAILURE_ERROR_CODE }),
      ),
    ).toBe(true);
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({
          title: "Provider error",
          message: "unexpected status 401 Unauthorized: Missing bearer token",
        }),
      ),
    ).toBe(true);
  });

  it("ignores usage limits, workspace errors, and ordinary provider errors", () => {
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({ failureClass: "usage_limit", title: "Usage limit reached" }),
      ),
    ).toBe(false);
    expect(
      isProviderSessionAuthRecoveryError(makeErrorItem({ code: WORKSPACE_MISSING_ERROR_CODE })),
    ).toBe(false);
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({ code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE }),
      ),
    ).toBe(false);
    expect(
      isProviderSessionAuthRecoveryError(
        makeErrorItem({ title: "Provider error", message: "Request timed out after 30s" }),
      ),
    ).toBe(false);
  });

  it("resolves the target provider instance from the run, session id, or fallback", () => {
    const runInstance = ProviderInstanceId.make("antigravity_pro");
    const fallbackInstance = ProviderInstanceId.make("codex");
    const item = makeErrorItem();

    expect(
      resolveErrorProviderInstanceId({
        item,
        runs: [{ id: RunId.make("run-1"), providerInstanceId: runInstance }],
        fallbackInstanceId: fallbackInstance,
      }),
    ).toBe(runInstance);

    expect(
      resolveErrorProviderInstanceId({
        item,
        runs: [],
        fallbackInstanceId: fallbackInstance,
      }),
    ).toBe(ProviderInstanceId.make("antigravity"));

    expect(
      resolveErrorProviderInstanceId({
        item: makeErrorItem({ message: "401 Unauthorized" }),
        runs: [],
        fallbackInstanceId: fallbackInstance,
      }),
    ).toBe(fallbackInstance);
  });
});
