import {
  settingsSecretLiteral,
  type ClaudeSettings,
  type CodexSettings,
  type ProviderDriverKind,
  type ServerProvider,
  type Sub2ApiProbeInput,
  type Sub2ApiProbeResult,
} from "@t3tools/contracts";
import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient } from "effect/http";
import * as ServerConfig from "../../config.ts";
import { ProviderDriverError } from "../Errors.ts";
import { sub2ApiHome } from "../sub2ApiHome.ts";
import { probeSub2Api, validSub2ApiInput } from "../sub2Api.ts";
import { startSub2ApiChatBridge } from "./sub2ApiChatBridge.ts";

export function sub2ApiLaunchArgs(url: string) {
  const definition = `model_providers.sub2api={name="Sub2API",base_url=${JSON.stringify(url + "/v1")},wire_api="responses",requires_openai_auth=false,supports_websockets=false,env_key="SUB2API_API_KEY"}`;
  return [
    'model_provider="sub2api"',
    definition,
    'shell_environment_policy.exclude=["SUB2API_API_KEY"]',
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
}

export const prepareSub2Api = Effect.fn("Sub2Api.prepare")(function* <
  C extends CodexSettings | ClaudeSettings,
>(driver: ProviderDriverKind, input: ProviderDriverCreateInput<C>) {
  const { config, environment, instanceId } = input;
  if (config.sub2apiUrl === undefined && config.sub2apiKey === undefined)
    return { config, environment, relay: undefined };
  const relay = validSub2ApiInput({
    url: config.sub2apiUrl ?? "",
    apiKey: settingsSecretLiteral(config.sub2apiKey),
    allowHttp: config.sub2apiAllowHttp === true,
  });
  if (!relay)
    return yield* new ProviderDriverError({
      driver,
      instanceId,
      detail: "Check the Sub2API URL, HTTP consent and API key.",
    });
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const homePath = sub2ApiHome(path, stateDir, driver, instanceId);
  const fs = yield* FileSystem.FileSystem;
  if (input.enabled)
    yield* fs.makeDirectory(homePath, { recursive: true, mode: 0o700 }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver,
            instanceId,
            detail: "Could not create the Sub2API instance directory.",
            cause,
          }),
      ),
    );
  const codex = driver === "codex";
  const useChatBridge =
    codex && input.enabled && "sub2apiWireApi" in config && config.sub2apiWireApi === "chat";
  const chatBridge = useChatBridge
    ? yield* startSub2ApiChatBridge({
        upstreamUrl: relay.url,
        apiKey: relay.apiKey,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver,
              instanceId,
              detail: "Could not start the Sub2API Chat Completions bridge.",
              cause,
            }),
        ),
      )
    : undefined;
  const codexBaseUrl = chatBridge ? chatBridge.baseUrl : relay.url;
  const codexApiKey = chatBridge ? chatBridge.localToken : relay.apiKey;
  const variables: Record<string, string> = codex
    ? {
        CODEX_HOME: homePath,
        T3CODE_CODEX_LAUNCH_ARGS: "",
        OPENAI_BASE_URL: "",
        OPENAI_API_KEY: "",
        CODEX_API_KEY: "",
        SUB2API_API_KEY: codexApiKey,
      }
    : {
        CLAUDE_CONFIG_DIR: homePath,
        ANTHROPIC_BASE_URL: relay.url,
        ANTHROPIC_AUTH_TOKEN: relay.apiKey,
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        CLAUDE_CODE_USE_BEDROCK: "",
        CLAUDE_CODE_USE_VERTEX: "",
        CLAUDE_CODE_USE_FOUNDRY: "",
      };
  const runtime = {
    ...config,
    homePath,
    launchArgs: codex ? sub2ApiLaunchArgs(codexBaseUrl) : "",
    ...(codex ? { shadowHomePath: "", setupMode: "existing" as const } : {}),
  };
  const { sub2apiKey: _secret, ...sanitized } = runtime;
  return {
    config: sanitized as C,
    environment: [
      ...environment.filter((v) => !Object.hasOwn(variables, v.name.toUpperCase())),
      ...Object.entries(variables).map(([name, value]) => ({
        name,
        value,
        sensitive: value === relay.apiKey || value === codexApiKey,
      })),
    ],
    relay,
  };
});

export function sub2ApiSnapshot(
  provider: ServerProvider,
  input: Sub2ApiProbeInput,
  result?: Sub2ApiProbeResult,
  preferred?: string,
): ServerProvider {
  const { modelsIncomplete: _incomplete, updateRequiredModels: _updates, ...base } = provider;
  const known = new Map(provider.models.map((model) => [model.slug, model]));
  const ids = new Set([
    ...(result?.models ?? []),
    ...provider.models.filter((model) => model.isCustom).map((model) => model.slug),
  ]);
  const ordered =
    preferred && ids.has(preferred)
      ? [preferred, ...Array.from(ids).filter((id) => id !== preferred)]
      : Array.from(ids);
  const models = Array.from(ordered, (slug, index) => ({
    ...(known.get(slug) ?? { slug, name: slug, isCustom: false, capabilities: null }),
    isDefault: index === 0,
  }));
  const invalid = result?.error === "unauthorized";
  const auth: ServerProvider["auth"] = {
    type: "sub2api",
    label: "Sub2API",
    endpoint: input.url,
    status: invalid ? "unauthenticated" : !result || result.error ? "unknown" : "authenticated",
  };
  const snapshot = { ...base, auth, models, usageLimits: result?.usageLimits };
  if (!result || !provider.enabled || !provider.installed || provider.status === "error")
    return snapshot;
  if (invalid) return { ...snapshot, status: "error", message: "Sub2API rejected the API key." };
  if (result.error) return { ...snapshot, status: "warning", message: "Could not reach Sub2API." };
  if (!models.length)
    return {
      ...snapshot,
      status: "warning",
      message: "Sub2API returned no models. Add a custom model.",
    };
  return { ...snapshot, status: "ready", message: undefined };
}

export function sub2ApiChecks<E>(
  input: Sub2ApiProbeInput,
  client: HttpClient.HttpClient,
  checkProvider: Effect.Effect<ServerProvider, E>,
  preferred?: string,
) {
  const probe = (usageOnly: boolean) =>
    probeSub2Api(input, usageOnly).pipe(Effect.provideService(HttpClient.HttpClient, client));
  return {
    checkProvider: Effect.zipWith(
      checkProvider,
      probe(false),
      (provider, result) => sub2ApiSnapshot(provider, input, result, preferred),
      { concurrent: true },
    ),
    checkUsageLimits: probe(true).pipe(Effect.map((result) => result.usageLimits)),
  };
}
