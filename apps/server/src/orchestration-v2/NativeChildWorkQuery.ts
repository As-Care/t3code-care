import {
  isProviderNativeSubagentThread,
  OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2GetSwarmInput,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2GetSwarmResult,
  OrchestrationV2GetNativeChildWorkError,
  type OrchestrationV2GetNativeChildWorkInput,
  type OrchestrationV2GetNativeChildWorkResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { readCodexSwarm } from "./CodexSwarm.ts";

import * as ServerConfig from "../config.ts";
import { readAntigravitySwarm } from "../provider/acp/AntigravitySwarm.ts";
import { readAntigravityChildWork } from "../provider/acp/AntigravityChildWork.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** Reads what a provider-native subagent's children did, on demand. Other providers stream real child sessions. */
export class NativeChildWorkQuery extends Context.Service<
  NativeChildWorkQuery,
  {
    readonly getSwarm: (
      input: OrchestrationV2GetSwarmInput,
    ) => Effect.Effect<OrchestrationV2GetSwarmResult, OrchestrationV2GetThreadProjectionError>;
    readonly getNativeChildWork: (
      input: OrchestrationV2GetNativeChildWorkInput,
    ) => Effect.Effect<
      OrchestrationV2GetNativeChildWorkResult,
      OrchestrationV2GetNativeChildWorkError
    >;
  }
>()("t3/orchestration-v2/NativeChildWorkQuery") {}

type SwarmReadInput = {
  run: OrchestrationV2Run;
  attempt: OrchestrationV2RunAttempt;
  provider: OrchestrationV2ProviderThread;
  live: boolean;
  revision: string | undefined;
};
type SwarmReader = (
  input: SwarmReadInput,
) => Effect.Effect<
  OrchestrationV2GetSwarmResult,
  Effect.Error<
    ReturnType<
      | typeof readCodexSwarm
      | typeof readAntigravitySwarm
      | typeof resolveAntigravityInstanceDirectories
    >
  >
>;

const NO_CHILDREN: OrchestrationV2GetNativeChildWorkResult = { children: [] };

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const getNativeChildWork = Effect.fn("NativeChildWorkQuery.getNativeChildWork")(
    function* (input: OrchestrationV2GetNativeChildWorkInput) {
      const { thread } = yield* threads.getThreadRecords(input.threadId, []);
      const parentThreadId = thread.lineage.parentThreadId;
      if (
        !isProviderNativeSubagentThread(thread) ||
        parentThreadId === null ||
        thread.forkedFrom?.type !== "node"
      ) {
        return NO_CHILDREN;
      }
      const subagentId = thread.forkedFrom.nodeId;
      const { subagents } = yield* threads.getThreadRecords(parentThreadId, ["subagents"]);
      const subagent = subagents.find(
        (candidate) => candidate.id === subagentId && candidate.childThreadId === thread.id,
      );
      const nativeTaskId = subagent?.nativeTaskRef?.nativeId;
      if (
        subagent?.driver !== "antigravity" ||
        subagent.origin !== "provider_native" ||
        subagent.runId === null ||
        !nativeTaskId
      ) {
        return NO_CHILDREN;
      }
      const others = subagents.filter(
        (candidate) =>
          candidate.id !== subagent.id &&
          candidate.driver === "antigravity" &&
          candidate.origin === "provider_native" &&
          candidate.providerInstanceId === subagent.providerInstanceId,
      );
      const { runs, providerThreads } = yield* threads.getThreadRecords(
        parentThreadId,
        ["runs", "providerThreads"],
        { runIds: [subagent.runId, ...others.flatMap((other) => other.runId ?? [])] },
      );
      const { attempts } = yield* threads.getThreadRecords(parentThreadId, ["attempts"], {
        attemptIds: runs.flatMap((run) => run.activeAttemptId ?? []),
      });
      const providerThreadOf = (runId: string | null) => {
        const providerThreadId = runs.find((run) => run.id === runId)?.providerThreadId;
        return providerThreads.find((candidate) => candidate.id === providerThreadId);
      };
      // Rollback moves the provider thread to a fresh session; a batch's records stay where it ran.
      const sessionOf = (runId: string | null) => {
        const attemptId = runs.find((run) => run.id === runId)?.activeAttemptId;
        return (
          attempts.find((attempt) => attempt.id === attemptId)?.nativeThreadId ??
          providerThreadOf(runId)?.nativeThreadRef?.nativeId
        );
      };
      const providerThread = providerThreadOf(subagent.runId);
      const rootSessionId = sessionOf(subagent.runId);
      if (!rootSessionId || providerThread?.providerInstanceId !== subagent.providerInstanceId) {
        return NO_CHILDREN;
      }
      const directories = yield* resolveAntigravityInstanceDirectories(
        stateDir,
        subagent.providerInstanceId,
      ).pipe(Effect.provideService(Digest.Digest, digest), Effect.provideService(Path.Path, path));
      const children = yield* readAntigravityChildWork({
        profileDirectory: directories.profile,
        rootSessionId,
        nativeTaskId,
        launch: { title: subagent.title, prompt: subagent.prompt },
        // Only batches from the same agent session can share its records.
        siblings: others.flatMap((other) => {
          const id = other.nativeTaskRef?.nativeId;
          return id && sessionOf(other.runId) === rootSessionId
            ? [{ nativeTaskId: id, title: other.title, prompt: other.prompt }]
            : [];
        }),
      });
      return { children };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetNativeChildWorkError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  const swarmReaders = new Map<string, SwarmReader>([
    ["codex", ({ run, live, revision }) => readCodexSwarm(sql, run, live, revision)],
    [
      "antigravity",
      Effect.fn("NativeChildWorkQuery.readAntigravity")(function* ({
        run,
        attempt,
        provider,
        live,
        revision,
      }: SwarmReadInput) {
        // A rewind can move the provider thread to a different board. Use the original attempt.
        const sessionId =
          attempt.nativeThreadId ?? (live ? provider.nativeThreadRef?.nativeId : undefined);
        if (!sessionId || sessionId.startsWith("pending:")) return { live };
        const { profile } = yield* resolveAntigravityInstanceDirectories(
          stateDir,
          run.providerInstanceId,
        ).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );
        return yield* readAntigravitySwarm(
          profile,
          sessionId,
          {
            live,
            start: DateTime.toEpochMillis(run.startedAt ?? run.requestedAt),
            end: run.completedAt ? DateTime.toEpochMillis(run.completedAt) : null,
          },
          revision,
        );
      }),
    ],
  ]);

  const getSwarm = Effect.fn("NativeChildWorkQuery.getSwarm")(
    function* (input: OrchestrationV2GetSwarmInput) {
      const { threadId, runId } = input;
      const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runIds: [runId],
      });
      const run = runs.find((entry) => entry.id === runId && entry.threadId === threadId);
      if (thread.deletedAt != null || !run || run.status === "rolled_back") return { live: false };
      const live = !ThreadManagement.isTerminalRunStatus(run.status);
      if (!run.activeAttemptId || !run.providerThreadId) return { live };
      const { attempts, providerThreads } = yield* threads.getThreadRecords(
        threadId,
        ["attempts", "providerThreads"],
        {
          attemptIds: [run.activeAttemptId],
          providerThreadIds: [run.providerThreadId],
        },
      );
      const attempt = attempts.find(
        (entry) => entry.id === run.activeAttemptId && entry.runId === run.id,
      );
      const provider = providerThreads.find((entry) => entry.id === run.providerThreadId);
      if (!attempt || !provider) return { live };
      if (
        provider.providerInstanceId !== run.providerInstanceId ||
        attempt.providerInstanceId !== run.providerInstanceId ||
        attempt.providerThreadId !== provider.id
      )
        return { live: false };
      const read = swarmReaders.get(provider.driver);
      if (!read) return { live: false };
      return yield* read({ run, attempt, provider, live, revision: input.revision });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: "Failed to load the swarm board.",
              cause,
            }),
        ),
      ),
  );

  return NativeChildWorkQuery.of({ getNativeChildWork, getSwarm });
});

export const layer = Layer.effect(NativeChildWorkQuery, make);
