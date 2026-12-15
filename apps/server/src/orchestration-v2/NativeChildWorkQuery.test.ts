import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  describeAntigravitySubagentLaunches,
} from "../provider/acp/AntigravityChildWork.ts";
import {
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
} from "../provider/acp/AntigravityChildWork.testkit.ts";
import * as NativeChildWorkQuery from "./NativeChildWorkQuery.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const childThreadId = ThreadId.make("thread-child");
const launch = describeAntigravitySubagentLaunches([LAUNCH]);

// A permission-prompt batch in session ROOT, plus an older batch with no launch text in `olderRun`.
// `rootThreadSession` is where the root provider thread points now; a rollback moves it.
const records = (olderRun: string, rootThreadSession: string) => ({
  thread: {
    id: childThreadId,
    creationSource: "provider",
    lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
    forkedFrom: { type: "node", nodeId: "subagent-new" },
  },
  subagents: [
    {
      id: "subagent-new",
      childThreadId,
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: "run-root",
      nativeTaskRef: { nativeId: "35bea692fa95447fbdae6333fec5515f" },
      ...launch,
    },
    {
      id: "subagent-old",
      childThreadId: "thread-old",
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: olderRun,
      nativeTaskRef: { nativeId: "0ld" },
      title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
      prompt: "Running",
    },
  ],
  runs: [
    { id: "run-root", providerThreadId: "provider-root", activeAttemptId: "attempt-root" },
    {
      id: "run-root-earlier",
      providerThreadId: "provider-root",
      activeAttemptId: "attempt-root-earlier",
    },
    { id: "run-other", providerThreadId: "provider-other", activeAttemptId: null },
  ],
  attempts: [
    { id: "attempt-root", nativeThreadId: ROOT },
    { id: "attempt-root-earlier", nativeThreadId: ROOT },
  ],
  providerThreads: [
    {
      id: "provider-root",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: rootThreadSession },
    },
    {
      id: "provider-other",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "00000000-0000-4000-8000-000000000000" },
    },
  ],
});

const readChildren = (olderRun: string, rootThreadSession = ROOT) =>
  Effect.gen(function* () {
    const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
    return (yield* query.getNativeChildWork({ threadId: childThreadId })).children;
  }).pipe(
    Effect.provide(
      NativeChildWorkQuery.layer.pipe(
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(records(olderRun, rootThreadSession) as never),
          }),
        ),
      ),
    ),
  );

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Sqlite.layerMemory,
    ServerConfig.layerTest(process.cwd(), { prefix: "native-child-work-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("NativeChildWorkQuery", (it) => {
  it.effect(
    "reads the selected run's board after a rewind without following links or crossing accounts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
        const dir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "swarm",
        );
        yield* fs.makeDirectory(dir, { recursive: true });
        const threadId = ThreadId.make("thread-parent");
        const runId = RunId.make("run-root");
        const fixture = records("run-other", "new-session");
        const start = DateTime.makeUnsafe("2026-12-14T10:00:00.900Z");
        const read = (
          revision?: string,
          account = instanceId,
          completedAt: DateTime.Utc | null = null,
        ) =>
          Effect.gen(function* () {
            const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
            return yield* query.getSwarm({ threadId, runId, ...(revision ? { revision } : {}) });
          }).pipe(
            Effect.provide(
              NativeChildWorkQuery.layer.pipe(
                Layer.provide(
                  Layer.mock(ThreadManagement.ThreadManagementService)({
                    getThreadRecords: () =>
                      Effect.succeed({
                        ...fixture,
                        runs: [
                          {
                            ...fixture.runs[0],
                            threadId,
                            status: completedAt ? "completed" : "running",
                            requestedAt: start,
                            startedAt: start,
                            completedAt,
                            providerInstanceId: instanceId,
                          },
                        ],
                        providerThreads: [{ ...fixture.providerThreads[0], driver: "antigravity" }],
                        attempts: [
                          {
                            ...fixture.attempts[0],
                            runId,
                            providerThreadId: "provider-root",
                            providerInstanceId: account,
                          },
                        ],
                      } as never),
                  }),
                ),
              ),
            ),
          );
        const roster = {
          title: "Review",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator" },
            reader: {
              wake_mode: "working",
              model: null,
              applied_model: { id: "future-format" },
              desired_model: "fallback",
            },
          },
        };
        yield* fs.writeFileString(path.join(dir, "members.json"), JSON.stringify(roster));
        yield* fs.writeFileString(
          path.join(dir, "plan.json"),
          JSON.stringify({
            tasks: { reader: "Check docs" },
            threads: [{ title: "Docs", tasks: ["reader"] }],
          }),
        );
        const first = JSON.stringify({
          seq: 1,
          agent: "coordinator",
          text: "@reader Read",
          kind: "brief",
        });
        const second = JSON.stringify({ seq: 2, agent: "reader", text: "@coordinator [done]" });
        const file = path.join(dir, "board.jsonl");
        yield* fs.writeFileString(file, first + "\n" + second.slice(0, 7));
        const initial = yield* read();
        expect(initial.board?.messages).toHaveLength(1);
        expect(initial.board?.members[1]).toMatchObject({
          state: "working",
          task: "Check docs",
          model: "fallback",
          group: "Docs",
        });
        expect(yield* read(initial.revision)).toEqual({ live: true, revision: initial.revision });
        yield* fs.writeFileString(file, first + "\n" + second);
        expect((yield* read(initial.revision)).board?.messages).toHaveLength(2);
        expect((yield* read(undefined, ProviderInstanceId.make("other"))).board).toBeUndefined();
        const meta = path.join(dir, "swarm.json");
        const create = (created_at: string) =>
          fs.writeFileString(meta, JSON.stringify({ created_at }));
        const end = DateTime.makeUnsafe("2026-12-14T10:02:00.600Z");
        yield* create("2026-12-14T09:00:00Z");
        expect(yield* read()).toEqual({ live: true });
        const line = (seq: number, time: string, text: string) =>
          JSON.stringify({ seq, time, text, agent: "reader" });
        yield* fs.writeFileString(
          file,
          [
            line(1, "2026-12-14T09:59:59Z", "old"),
            line(3, "2026-12-14T10:01:00Z", "duplicate"),
            line(2, "2026-12-14T10:00:00Z", "first"),
            line(3, "2026-12-14T10:01:00Z", "second"),
            line(4, "2026-12-14T10:02:01Z", "later"),
            second.slice(0, 7),
          ].join("\n"),
        );
        const continued = yield* read();
        expect(continued.board?.messages.map((m) => m.text)).toEqual(["first", "second", "later"]);
        expect(continued.board?.members[1]).toMatchObject({
          state: "working",
          task: "",
          group: "",
        });
        const ended = yield* read(continued.revision, instanceId, end);
        expect(ended.live).toBe(false);
        expect(ended.board?.messages.map((m) => m.text)).toEqual(["first", "second"]);
        expect(ended.board?.members.map((m) => m.name)).toEqual(["coordinator", "reader"]);
        expect(ended.board?.members[1]).toMatchObject({ state: "idle", task: "", group: "" });
        yield* create("2026-12-14T10:03:00Z");
        expect(yield* read(undefined, instanceId, end)).toEqual({ live: false });
        yield* create("2026-12-14T10:00:00Z");
        yield* fs.writeFileString(
          file,
          [
            first,
            second,
            ...Array.from({ length: 302 }, (_, i) =>
              line(i + 3, "2026-12-14T10:00:05Z", i === 301 ? "a".repeat(17000) : "message"),
            ),
          ].join("\n"),
        );
        const large = (yield* read()).board;
        expect(large?.truncated).toBe(true);
        expect(large?.messages).toHaveLength(300);
        expect(large?.messages[0]?.seq).toBe(5);
        expect(large?.prior).toEqual({ assigned: ["reader"], done: ["reader"] });
        yield* create("2026-12-14T09:00:00Z");
        expect((yield* read()).board?.prior).toBeUndefined();
        yield* create("2026-12-14T10:00:00Z");
        expect(large?.messages.at(-1)?.text.endsWith("…")).toBe(true);
        const limit = 1024 * 1024;
        yield* fs.writeFileString(
          file,
          "older\n" + first + "\n" + " ".repeat(limit - first.length - 1),
        );
        const boundary = (yield* read()).board;
        expect(boundary?.messages.map((m) => m.seq)).toEqual([1]);
        expect(boundary?.truncated).toBe(true);
        if (path.sep !== "\\") {
          const outside = path.join(profile, "another-board");
          yield* fs.rename(file, outside);
          yield* fs.symlink(outside, file);
          expect((yield* read()).board?.messages).toEqual([]);
        }
      }),
  );
  it.effect("weighs only batches from the same agent session", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
      yield* makeProfile({
        profile,
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const fromOtherSession = yield* readChildren("run-other");
      expect(fromOtherSession.map((child) => child.conversationId)).toEqual([CHILD]);
      // An earlier run in the same session may own the only record.
      expect(yield* readChildren("run-root-earlier")).toEqual([]);
      // After a rollback, kept batches still read the session they ran in.
      const rolledBack = "1a7f8b0c-3c55-4c1e-9a43-5d0e2b6f9c11";
      expect(
        (yield* readChildren("run-other", rolledBack)).map((child) => child.conversationId),
      ).toEqual([CHILD]);
      expect(yield* readChildren("run-root-earlier", rolledBack)).toEqual([]);
    }),
  );
});
