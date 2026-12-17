import type {
  DesktopUpdateActionResult,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  DEFAULT_CARE_UPDATE_REPOSITORY,
  GitHubReleasesResponseSchema,
  normalizeCareVersion,
  selectNewerCareUpdate,
} from "./careReleases.ts";

declare const __T3CODE_BUILD_CARE_VERSION__: string | undefined;
declare const __T3CODE_BUILD_CARE_UPDATE_REPOSITORY__: string | undefined;

const STARTUP_CHECK_DELAY = Duration.seconds(15);
const POLL_CHECK_INTERVAL = Duration.hours(4);
const FETCH_TIMEOUT = Duration.seconds(15);
const GITHUB_RELEASES_LIMIT = 15;

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("care-updater");

function resolveBuiltCareVersion(fallbackAppVersion: string): string {
  const built =
    typeof __T3CODE_BUILD_CARE_VERSION__ === "undefined"
      ? ""
      : __T3CODE_BUILD_CARE_VERSION__.trim();
  if (built.length > 0) return normalizeCareVersion(built);
  return normalizeCareVersion(fallbackAppVersion);
}

function resolveCareRepository(): string {
  const built =
    typeof __T3CODE_BUILD_CARE_UPDATE_REPOSITORY__ === "undefined"
      ? ""
      : __T3CODE_BUILD_CARE_UPDATE_REPOSITORY__.trim();
  return /^[\w.-]+\/[\w.-]+$/u.test(built) ? built : DEFAULT_CARE_UPDATE_REPOSITORY;
}

function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Could not reach GitHub Releases.";
  const firstLine = (raw.split(/[\r\n]/u, 1)[0] ?? "").trim();
  return firstLine.length > 0 ? firstLine.slice(0, 240) : "Could not reach GitHub Releases.";
}

export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const httpClient = yield* HttpClient.HttpClient;

  const currentVersion = resolveBuiltCareVersion(environment.appVersion);
  const repository = resolveCareRepository();
  const isDisabled = config.disableAutoUpdate;
  const disabledMessage = isDisabled
    ? "Automatic updates are disabled by the T3CODE_DISABLE_AUTO_UPDATE setting."
    : null;

  const initialState: DesktopUpdateState = {
    enabled: !isDisabled,
    status: isDisabled ? "disabled" : "idle",
    channel: "latest",
    currentVersion,
    hostArch: environment.runtimeInfo.hostArch,
    appArch: environment.runtimeInfo.appArch,
    runningUnderArm64Translation: environment.runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: disabledMessage,
    errorContext: null,
    canRetry: false,
  };

  const stateRef = yield* Ref.make<DesktopUpdateState>(initialState);
  const checkingRef = yield* Ref.make(false);
  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  const stateMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(stateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.set(stateRef, state).pipe(Effect.andThen(PubSub.publish(stateChanges, state))),
      )
      .pipe(Effect.andThen(emitState));

  const fetchReleases = Effect.gen(function* () {
    const request = HttpClientRequest.get(
      `https://api.github.com/repos/${repository}/releases?per_page=${GITHUB_RELEASES_LIMIT}`,
    ).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
      HttpClientRequest.setHeader("User-Agent", `T3-Code-Care/${currentVersion}`),
      HttpClientRequest.setHeader("X-GitHub-Api-Version", "2022-11-28"),
    );
    const response = yield* httpClient
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(GitHubReleasesResponseSchema)),
        Effect.timeout(FETCH_TIMEOUT),
      );
    return response;
  });

  const check = Effect.fn("CareDesktopUpdates.check")(function* (
    reason: string,
  ): Effect.fn.Return<DesktopUpdateCheckResult> {
    if (isDisabled) {
      return { checked: false, state: yield* Ref.get(stateRef) };
    }
    const acquired = yield* Ref.modify(checkingRef, (checking) =>
      checking ? ([false, true] as const) : ([true, true] as const),
    );
    if (!acquired) {
      return { checked: false, state: yield* Ref.get(stateRef) };
    }

    const previousState = yield* Ref.get(stateRef);
    const isBackgroundReason = reason === "startup" || reason === "poll";

    return yield* Effect.gen(function* () {
      yield* logInfo("checking Care GitHub releases", { reason, currentVersion, repository });
      yield* setState({
        ...previousState,
        status: "checking",
        message: null,
        errorContext: null,
        canRetry: false,
      });

      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const result = yield* fetchReleases.pipe(Effect.result);

      if (result._tag === "Failure") {
        const message = sanitizeErrorMessage(result.failure);
        yield* logWarning("Care GitHub release check failed", { reason, message });
        if (isBackgroundReason && previousState.status === "available") {
          const restored: DesktopUpdateState = { ...previousState, checkedAt };
          yield* setState(restored);
          return { checked: false, state: restored };
        }
        const errored: DesktopUpdateState = {
          ...previousState,
          status: isBackgroundReason ? previousState.status : "error",
          checkedAt,
          message: isBackgroundReason ? previousState.message : message,
          errorContext: isBackgroundReason ? previousState.errorContext : "check",
          canRetry: !isBackgroundReason,
        };
        yield* setState(errored);
        return { checked: false, state: errored };
      }

      const selected = selectNewerCareUpdate({
        releases: result.success,
        currentVersion,
        platform: environment.platform,
        arch: environment.runtimeInfo.appArch,
      });

      if (selected) {
        yield* logInfo("Care update available", {
          currentVersion,
          availableVersion: selected.version,
          releaseUrl: selected.releaseUrl,
        });
        const nextState: DesktopUpdateState = {
          ...previousState,
          enabled: true,
          status: "available",
          availableVersion: selected.version,
          downloadedVersion: null,
          releaseNotes: selected.releaseNotes,
          omittedReleaseCount: selected.omittedReleaseCount,
          downloadPercent: null,
          checkedAt,
          message: null,
          errorContext: null,
          canRetry: false,
          releaseUrl: selected.releaseUrl,
          ...(selected.downloadUrl ? { downloadUrl: selected.downloadUrl } : {}),
        };
        yield* setState(nextState);
        return { checked: true, state: nextState };
      }

      const upToDate: DesktopUpdateState = {
        ...previousState,
        enabled: true,
        status: "up-to-date",
        availableVersion: null,
        downloadedVersion: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        downloadPercent: null,
        checkedAt,
        message: null,
        errorContext: null,
        canRetry: false,
      };
      yield* setState(upToDate);
      return { checked: true, state: upToDate };
    }).pipe(Effect.ensuring(Ref.set(checkingRef, false)));
  });

  return DesktopUpdates.DesktopUpdates.of({
    getState: Ref.get(stateRef),
    isActionActive: Ref.get(checkingRef),
    isInstallActive: Effect.succeed(false),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const latest = yield* Ref.get(stateRef);
        const subscription = yield* PubSub.subscribe(stateChanges);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: Effect.succeed(Option.fromNullishOr(disabledMessage)),
    configure: Effect.gen(function* () {
      yield* Ref.set(desktopState.canInstallUpdates, false);
      yield* setState(initialState);
      if (isDisabled || !environment.isPackaged) {
        return;
      }
      yield* Effect.sleep(STARTUP_CHECK_DELAY).pipe(
        Effect.andThen(check("startup")),
        Effect.andThen(check("poll").pipe(Effect.repeat(Schedule.spaced(POLL_CHECK_INTERVAL)))),
        Effect.ignore,
        Effect.forkScoped,
      );
    }).pipe(Effect.withSpan("care.updates.configure")),
    setChannel: Effect.fn("CareDesktopUpdates.setChannel")(function* () {
      return yield* Ref.get(stateRef);
    }),
    check,
    download: Effect.gen(function* () {
      const state = yield* Ref.get(stateRef);
      const targetUrl = state.releaseUrl ?? state.downloadUrl;
      if (!targetUrl) {
        return { accepted: false, completed: false, state } satisfies DesktopUpdateActionResult;
      }
      const opened = yield* electronShell.openExternal(targetUrl);
      return { accepted: opened, completed: false, state } satisfies DesktopUpdateActionResult;
    }),
    install: Effect.gen(function* () {
      const state = yield* Ref.get(stateRef);
      return { accepted: false, completed: false, state } satisfies DesktopUpdateActionResult;
    }),
    installPrepared: Effect.fn("CareDesktopUpdates.installPrepared")(function* () {
      const state = yield* Ref.get(stateRef);
      return { accepted: false, completed: false, failed: false, state };
    }),
  });
});

export const layer = Layer.effect(DesktopUpdates.DesktopUpdates, make);
