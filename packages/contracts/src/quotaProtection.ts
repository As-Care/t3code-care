import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const QuotaProtectionPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  mode: Schema.Literals(["ask", "warn", "strict"]),
  windows: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      enabled: Schema.Boolean,
      threshold: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
    }),
  ).check(Schema.isMaxLength(128)),
});
export type QuotaProtectionPolicy = typeof QuotaProtectionPolicy.Type;

export const QuotaProtectionWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  remaining: Schema.optional(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  resetsAt: Schema.optional(IsoDateTime),
  exempt: Schema.Boolean,
});
export type QuotaProtectionWindow = typeof QuotaProtectionWindow.Type;

export const QuotaProtectionRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  runId: RunId,
  model: TrimmedNonEmptyString,
  phase: Schema.Literals(["waiting", "running", "notice"]),
  reasons: Schema.Array(TrimmedNonEmptyString),
  unknownPool: Schema.optional(Schema.Literal(true)),
  canContinue: Schema.Boolean,
  canExempt: Schema.Boolean,
});
export type QuotaProtectionRequest = typeof QuotaProtectionRequest.Type;

const identity = { accountKey: TrimmedNonEmptyString, revision: NonNegativeInt };
export const QuotaProtectionState = Schema.Struct({
  ...identity,
  policy: QuotaProtectionPolicy,
  windows: Schema.Array(QuotaProtectionWindow),
  requests: Schema.Array(QuotaProtectionRequest),
});
export type QuotaProtectionState = typeof QuotaProtectionState.Type;

export const SetQuotaProtectionInput = Schema.Struct({
  ...identity,
  instanceId: ProviderInstanceId,
  policy: QuotaProtectionPolicy,
});
export type SetQuotaProtectionInput = typeof SetQuotaProtectionInput.Type;
export const ResolveQuotaProtectionInput = Schema.Struct({
  ...identity,
  instanceId: ProviderInstanceId,
  requestId: TrimmedNonEmptyString,
  action: Schema.Literals(["continue", "exempt", "stop", "dismiss"]),
});
export type ResolveQuotaProtectionInput = typeof ResolveQuotaProtectionInput.Type;
