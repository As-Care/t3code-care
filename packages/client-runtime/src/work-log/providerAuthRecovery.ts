import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  PROVIDER_SESSION_OPEN_FAILURE_ERROR_CODE,
  PROVIDER_SIGN_IN_REQUIRED_ERROR_CODE,
  ProviderInstanceId,
  WORKSPACE_MISSING_ERROR_CODE,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

const PROVIDER_SESSION_INSTANCE_PATTERN = /provider-session:provider-instance:([^:\s.,;]+):/u;

const AUTH_RECOVERY_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /^Failed to open [a-z0-9_-]+ provider session\b/iu,
  /\bsign in to .+ in settings\b/iu,
  /\b401\s+unauthorized\b/iu,
  /\b(?:not\s+signed\s+in|not\s+authenticated|authentication\s+failed|authentication_error|invalid_grant|token\s+expired|re-?authenticate)\b/iu,
];

export type ProviderAuthRecoveryRunRef = {
  readonly id: RunId;
  readonly providerInstanceId: ProviderInstanceId;
};

export function isProviderSessionAuthRecoveryError(
  item: OrchestrationV2TurnItem | null | undefined,
): boolean {
  if (item === null || item === undefined || item.type !== "error" || item.status !== "failed") {
    return false;
  }
  if (item.failure.class === "usage_limit") {
    return false;
  }
  const code = item.failure.code;
  if (
    code === WORKSPACE_MISSING_ERROR_CODE ||
    code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
  ) {
    return false;
  }
  if (
    code === PROVIDER_SIGN_IN_REQUIRED_ERROR_CODE ||
    code === PROVIDER_SESSION_OPEN_FAILURE_ERROR_CODE ||
    item.title === "Provider session failed to open"
  ) {
    return true;
  }
  return AUTH_RECOVERY_MESSAGE_PATTERNS.some((pattern) => pattern.test(item.failure.message));
}

export function resolveErrorProviderInstanceId(input: {
  readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
  readonly runs?: ReadonlyArray<ProviderAuthRecoveryRunRef>;
  readonly fallbackInstanceId?: ProviderInstanceId | null | undefined;
}): ProviderInstanceId | null {
  if (input.item.runId !== null && input.runs !== undefined) {
    const matchingRun = input.runs.find((run) => run.id === input.item.runId);
    if (matchingRun !== undefined) {
      return matchingRun.providerInstanceId;
    }
  }
  const match = PROVIDER_SESSION_INSTANCE_PATTERN.exec(input.item.failure.message);
  if (match?.[1]) {
    let rawInstanceId = match[1];
    try {
      rawInstanceId = decodeURIComponent(rawInstanceId);
    } catch {
      // Keep the raw segment if it contains literal percent signs.
    }
    const decoded = decodeProviderInstanceId(rawInstanceId);
    if (Option.isSome(decoded)) {
      return decoded.value;
    }
  }
  return input.fallbackInstanceId ?? null;
}
