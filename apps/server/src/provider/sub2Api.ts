// oxlint-disable-next-line effecttsgo/node-builtin-import -- The same key should own its quota across restarts.
import * as NodeCrypto from "node:crypto";
import {
  normalizeSub2ApiUrl,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type Sub2ApiProbeInput,
  type Sub2ApiProbeResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { readQuotaBody } from "../usage/readQuotaBody.ts";

const numeric = Schema.optional(Schema.NullOr(Schema.Finite));
const timestamp = Schema.optional(Schema.NullOr(Schema.String));
const usageSchema = Schema.Struct({
  mode: Schema.optional(Schema.NullOr(Schema.String)),
  isValid: Schema.optional(Schema.Boolean),
  remaining: numeric,
  balance: numeric,
  expires_at: timestamp,
  quota: Schema.optional(
    Schema.NullOr(Schema.Struct({ limit: numeric, used: numeric, remaining: numeric })),
  ),
  rate_limits: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          window: Schema.String,
          limit: numeric,
          used: numeric,
          remaining: numeric,
          reset_at: timestamp,
        }),
      ),
    ),
  ),
  subscription: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        daily_usage_usd: numeric,
        daily_limit_usd: numeric,
        weekly_usage_usd: numeric,
        weekly_limit_usd: numeric,
        monthly_usage_usd: numeric,
        monthly_limit_usd: numeric,
        expires_at: timestamp,
      }),
    ),
  ),
  usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        today: Schema.optional(
          Schema.NullOr(
            Schema.Struct({ actual_cost: numeric, requests: numeric, total_tokens: numeric }),
          ),
        ),
      }),
    ),
  ),
});
const modelsSchema = Schema.Struct({
  data: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))),
  models: Schema.optional(Schema.Array(Schema.Struct({ slug: Schema.String }))),
});

function iso(value: string | undefined | null) {
  return value && Number.isFinite(Date.parse(value))
    ? DateTime.formatIso(DateTime.makeUnsafe(Date.parse(value)))
    : undefined;
}

function limitsFor(
  usage: typeof usageSchema.Type,
  checkedAt: string,
  credentialFingerprint: string,
): ServerProviderUsageLimits {
  const windows: ServerProviderUsageWindow[] = [];
  const add = (
    label: string,
    limit?: number | null,
    used?: number | null,
    reset?: string | null,
  ) => {
    if (limit == null || limit <= 0 || used == null) return;
    const windowDurationMins = ({ "5h": 300, "1d": 1440, "7d": 10080 } as Record<string, number>)[
      label
    ];
    windows.push({
      id: `sub2api:${label}`,
      label,
      kind:
        label === "5h"
          ? "session"
          : label === "7d"
            ? "weekly"
            : label === "Monthly"
              ? "monthly"
              : "other",
      usedPercent: Math.max(0, Math.min(100, (used / limit) * 100)),
      resetsAt: iso(reset),
      windowDurationMins,
    });
  };
  const sub = usage.subscription;
  const key = usage.quota;
  const isQuotaLimited =
    usage.mode === "quota_limited" ||
    (usage.mode == null && key != null && !sub && usage.balance == null);
  if (isQuotaLimited) {
    add("Key", key?.limit, key?.used);
    for (const rate of usage.rate_limits ?? []) {
      if (["5h", "1d", "7d"].includes(rate.window))
        add(rate.window, rate.limit, rate.used, rate.reset_at);
    }
  } else if (sub) {
    add("1d", sub.daily_limit_usd, sub.daily_usage_usd);
    add("7d", sub.weekly_limit_usd, sub.weekly_usage_usd);
    add("Monthly", sub.monthly_limit_usd, sub.monthly_usage_usd);
  }
  const today = usage.usage?.today;
  const remaining = usage.remaining != null && usage.remaining >= 0 ? usage.remaining : undefined;
  const count = (value?: number | null) =>
    value != null && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const summary = {
    balanceUsd: !isQuotaLimited && !sub ? (usage.balance ?? remaining) : undefined,
    keyRemainingUsd: isQuotaLimited ? (key?.remaining ?? remaining) : undefined,
    subscriptionRemainingUsd: sub ? remaining : undefined,
    todayUsd: today?.actual_cost ?? undefined,
    todayRequests: count(today?.requests),
    todayTokens: count(today?.total_tokens),
    expiresAt: iso(sub?.expires_at ?? usage.expires_at),
  };
  return {
    checkedAt,
    credentialFingerprint,
    windows,
    sub2api: Object.values(summary).some((value) => value !== undefined) ? summary : undefined,
  };
}

export function validSub2ApiInput(input: Sub2ApiProbeInput) {
  const url = normalizeSub2ApiUrl(input.url);
  return url &&
    (input.allowHttp || url.startsWith("https://")) &&
    /^[\x21-\x7e]+$/u.test(input.apiKey)
    ? { ...input, url }
    : undefined;
}

const get = Effect.fn("Sub2Api.get")(
  function* <S extends Schema.Top & { DecodingServices: never; Encoded: string }>(
    input: Sub2ApiProbeInput,
    path: string,
    schema: S,
  ) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(`${input.url}/v1/${path}`).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${input.apiKey}`),
        HttpClientRequest.setHeader("Accept", "application/json"),
      ),
    );
    if (response.status === 401 || response.status === 403)
      return yield* Effect.fail("unauthorized" as const);
    if (response.status !== 200) return yield* Effect.fail("unavailable" as const);
    return yield* Schema.decodeEffect(schema)(yield* readQuotaBody(response));
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("6 seconds"),
  Effect.result,
);

const decodeModels = Schema.fromJsonString(modelsSchema);
const decodeUsage = Schema.fromJsonString(usageSchema);
export const probeSub2Api = Effect.fn("Sub2Api.probe")(function* (
  raw: Sub2ApiProbeInput,
  usageOnly = false,
): Effect.fn.Return<Sub2ApiProbeResult, never, HttpClient.HttpClient> {
  const input = validSub2ApiInput(raw);
  if (!input) return { models: [], error: "invalid" };
  const [list, quota] = yield* Effect.all(
    [
      usageOnly ? Effect.undefined : get(input, "models", decodeModels),
      get(input, "usage?days=1", decodeUsage),
    ],
    { concurrency: 2 },
  );
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const credentialFingerprint = NodeCrypto.createHash("sha256")
    .update(input.url)
    .update("\0")
    .update(input.apiKey)
    .digest("hex");
  const data = list?._tag === "Success" ? list.success : undefined;
  const models = [
    ...new Set(
      (data?.data?.map((m) => m.id) ?? data?.models?.map((m) => m.slug) ?? [])
        .map((id) => id.trim())
        .filter(
          (id) => /^[a-z0-9][a-z0-9._:/@+-]{0,199}$/iu.test(id) && !id.includes(input.apiKey),
        ),
    ),
  ].slice(0, 500);
  const usage = quota._tag === "Success" ? quota.success : undefined;
  const rejected =
    usage?.isValid === false ||
    (list?._tag === "Failure" && list.failure === "unauthorized") ||
    (!models.length && quota._tag === "Failure" && quota.failure === "unauthorized");
  if (rejected)
    return {
      models: [],
      error: "unauthorized",
      usageLimits: {
        checkedAt,
        credentialFingerprint,
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    };
  return {
    models,
    error: !usage && !models.length ? "unavailable" : undefined,
    usageLimits: usage
      ? limitsFor(usage, checkedAt, credentialFingerprint)
      : { checkedAt, credentialFingerprint, windows: [], unavailable: { reason: "probeFailed" } },
  };
});
