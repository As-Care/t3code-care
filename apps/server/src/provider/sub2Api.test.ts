import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  Sub2ApiProbeResult,
  normalizeSub2ApiUrl,
} from "@t3tools/contracts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  mapSettingsSecrets,
  SECRET_REDACTED,
  withoutRedirectedSecrets,
} from "../settingsSecrets.ts";
import { sub2ApiLaunchArgs } from "./Drivers/Sub2Api.ts";
import { probeSub2Api } from "./sub2Api.ts";

const isProbeResult = Schema.is(Sub2ApiProbeResult);
const input = { url: "https://gateway.test/prefix/v1/", apiKey: "fixture-token", allowHttp: false };

it("stores relay keys as secrets and never forwards retained keys to a new URL", () => {
  const id = ProviderInstanceId.make("gateway");
  for (const driver of ["codex", "claudeAgent"]) {
    const settings = (url: string, key: string) => ({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [id]: {
          driver: ProviderDriverKind.make(driver),
          config: { sub2apiUrl: url, sub2apiKey: key },
        },
      },
    });
    const current = settings(input.url, input.apiKey);
    const masked = mapSettingsSecrets(current, () => ({ redacted: true, value: "" }));
    expect(masked.providerInstances[id]?.config).toEqual({
      sub2apiUrl: input.url,
      sub2apiKey: SECRET_REDACTED,
    });
    const changed = withoutRedirectedSecrets(
      current,
      settings("https://other.test", SECRET_REDACTED),
    );
    expect(changed.providerInstances[id]?.config).toMatchObject({ sub2apiKey: "" });
  }
});

it("normalizes the API root and keeps the credential out of CLI flags", () => {
  expect(normalizeSub2ApiUrl(input.url)).toBe("https://gateway.test/prefix");
  for (const bad of [
    "ftp://example.test",
    "https://a:b@example.test",
    "https://example.test/?key=x",
    "https://example.test/#frag",
  ])
    expect(normalizeSub2ApiUrl(bad)).toBeUndefined();
  const args = tokenizeCliArgs(sub2ApiLaunchArgs("https://gateway.test/prefix"));
  expect(args[3]).toContain('base_url="https://gateway.test/prefix/v1"');
  expect(args[3]).toContain('env_key="SUB2API_API_KEY"');
  expect(args.join(" ")).not.toContain(input.apiKey);
});

it.effect("requires explicit consent before sending anything to an HTTP server", () =>
  probeSub2Api({ ...input, url: "http://gateway.test" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected request")),
    ),
    Effect.map((result) => expect(result.error).toBe("invalid")),
  ),
);

it.effect("discovers models and distinguishes wallet, key and subscription quotas", () =>
  Effect.gen(function* () {
    let status = 200;
    let body: unknown = {
      mode: "unrestricted",
      balance: 0,
      usage: { today: { actual_cost: 0.1, requests: 2, total_tokens: 334 } },
    };
    const requests: string[] = [];
    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        expect(request.headers.authorization).toBe("Bearer fixture-token");
        requests.push(url.pathname);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            url.pathname.endsWith("/models")
              ? { data: [{ id: "gpt-test" }, { id: "gpt-test" }, { id: input.apiKey }] }
              : body,
            { status },
          ),
        );
      }),
    );
    const probe = (usageOnly = false) =>
      probeSub2Api(input, usageOnly).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const wallet = yield* probe();
    expect(isProbeResult(wallet)).toBe(true);
    expect(requests.sort()).toEqual(["/prefix/v1/models", "/prefix/v1/usage"]);
    expect(wallet.models).toEqual(["gpt-test"]);
    expect(wallet.usageLimits?.windows).toEqual([]);
    expect(wallet.usageLimits?.sub2api).toMatchObject({
      balanceUsd: 0,
      todayUsd: 0.1,
      todayRequests: 2,
      todayTokens: 334,
    });
    body = {
      mode: "quota_limited",
      quota: { limit: 100, used: 75, remaining: 25 },
      rate_limits: [{ window: "5h", limit: 10, used: 2, reset_at: "2026-06-02T02:10:00Z" }],
    };
    const key = yield* probe(true);
    expect(requests).toHaveLength(3);
    expect(key.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([75, 20]);
    expect(key.usageLimits?.sub2api?.keyRemainingUsd).toBe(25);
    expect(key.usageLimits?.sub2api?.balanceUsd).toBeUndefined();
    body = {
      mode: "unrestricted",
      subscription: { daily_limit_usd: 20, daily_usage_usd: 10 },
      remaining: 10,
    };
    const plan = yield* probe(true);
    expect(plan.usageLimits?.sub2api?.subscriptionRemainingUsd).toBe(10);
    expect(plan.usageLimits?.windows[0]?.usedPercent).toBe(50);
    body = {
      balance: 12.5,
      usage: { today: { actual_cost: 0.25, requests: 3, total_tokens: 1500 } },
    };
    const legacy = yield* probe(true);
    expect(legacy.usageLimits?.sub2api).toMatchObject({
      balanceUsd: 12.5,
      todayUsd: 0.25,
      todayRequests: 3,
      todayTokens: 1500,
    });
    body = { mode: "unrestricted", remaining: -1 };
    expect((yield* probe(true)).usageLimits?.sub2api).toBeUndefined();
    status = 401;
    expect((yield* probe()).error).toBe("unauthorized");
    status = 500;
    expect((yield* probe()).usageLimits?.unavailable?.reason).toBe("probeFailed");
  }),
);
