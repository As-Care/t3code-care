import { ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";
import * as SeepLabGate from "./SeepLabGate.ts";

describe("classifySeepLabCommand", () => {
  it("recognizes enter and exit triggers without false positives", () => {
    expect(SeepLabGate.classifySeepLabCommand("lab: analyze app.apk")).toBe("enter");
    expect(SeepLabGate.classifySeepLabCommand("LAB: check binary")).toBe("enter");
    expect(SeepLabGate.classifySeepLabCommand("lab：分析这个 apk")).toBe("enter");
    expect(SeepLabGate.classifySeepLabCommand("实验：排查授权流")).toBe("enter");
    expect(SeepLabGate.classifySeepLabCommand("进入实验：开始")).toBe("enter");
    expect(SeepLabGate.classifySeepLabCommand("退出实验")).toBe("exit");
    expect(SeepLabGate.classifySeepLabCommand("退出工作环境")).toBe("exit");
    expect(SeepLabGate.classifySeepLabCommand("exit lab")).toBe("exit");
    expect(SeepLabGate.classifySeepLabCommand("please exit lab now")).toBe("exit");

    expect(SeepLabGate.classifySeepLabCommand("check https://gitlab:8080/org/repo")).toBeNull();
    expect(SeepLabGate.classifySeepLabCommand("collab: fix bug")).toBeNull();
    expect(SeepLabGate.classifySeepLabCommand("ordinary coding request")).toBeNull();
  });
});

describe("resolveSeepLabSystemPromptPath", () => {
  it("expands home directory and resolves Tool/prompts/SYSTEM.md", () => {
    expect(SeepLabGate.resolveSeepLabSystemPromptPath("", "/Users/demo")).toBeNull();
    expect(
      SeepLabGate.resolveSeepLabSystemPromptPath("~/tools/Seep-Reverse-Lab", "/Users/demo"),
    ).toBe("/Users/demo/tools/Seep-Reverse-Lab/Tool/prompts/SYSTEM.md");
    expect(SeepLabGate.resolveSeepLabSystemPromptPath("~/custom/SYSTEM.md", "/Users/demo")).toBe(
      "/Users/demo/custom/SYSTEM.md",
    );
    expect(
      SeepLabGate.resolveSeepLabLexiconPath(
        "C:\\tools\\Seep-Reverse-Lab\\Tool\\prompts\\SYSTEM.md",
      ),
    ).toBe("C:\\tools\\Seep-Reverse-Lab\\Tool\\prompts\\LEXICON.md");
    expect(
      SeepLabGate.resolveSeepLabLexiconPath("/Users/demo/Seep-Reverse-Lab/Tool/prompts/SYSTEM.md"),
    ).toBe("/Users/demo/Seep-Reverse-Lab/Tool/prompts/LEXICON.md");
  });
});

const withTempRepoGate = <A, E>(
  settings: {
    readonly seepLabEnabled: boolean;
    readonly seepLabRepoPath?: string;
    readonly lexiconContent?: string;
  },
  program: (gate: SeepLabGate.SeepLabGate["Service"], repoDir: string) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-seep-lab-test-" });
      const promptsDir = path.join(tempDir, "Tool", "prompts");
      yield* fs.makeDirectory(promptsDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(promptsDir, "SYSTEM.md"),
        "# Seep Lab Protocol\nAudit authorized targets only.",
      );
      if (settings.lexiconContent !== undefined) {
        yield* fs.writeFileString(path.join(promptsDir, "LEXICON.md"), settings.lexiconContent);
      }
      const gate = yield* SeepLabGate.SeepLabGate.pipe(
        Effect.provide(
          SeepLabGate.layer.pipe(
            Layer.provide(
              ServerSettings.layerTest({
                seepLabEnabled: settings.seepLabEnabled,
                seepLabRepoPath: settings.seepLabRepoPath ?? tempDir,
              }),
            ),
          ),
        ),
      );
      return yield* program(gate, tempDir);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

describe("SeepLabGate service", () => {
  it.effect("stays completely inactive when seepLabEnabled is false", () =>
    withTempRepoGate({ seepLabEnabled: false }, (gate) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-disabled");
        const turn = yield* gate.prepareTurnContext({
          threadId,
          providerThreadId: "pt-1",
          userText: "lab: analyze app.apk",
          isSlashCommand: false,
          compact: false,
        });
        expect(turn.active).toBe(false);
        expect(turn.context).toBe("");
        const state = yield* gate.getThreadState(threadId);
        expect(state).toEqual({ enabled: false, configured: true, active: false });
      }),
    ),
  );

  it.effect(
    "isolates per-thread state, delivers SYSTEM.md once per provider thread, and emits exit note",
    () =>
      withTempRepoGate({ seepLabEnabled: true }, (gate) =>
        Effect.gen(function* () {
          const threadA = ThreadId.make("thread-a");
          const threadB = ThreadId.make("thread-b");

          const first = yield* gate.prepareTurnContext({
            threadId: threadA,
            providerThreadId: "pt-a1",
            userText: "lab: analyze target.apk",
            isSlashCommand: false,
            compact: false,
          });
          expect(first.active).toBe(true);
          expect(first.context).toContain("<seep_lab_mode>");
          expect(first.context).toContain("# Seep Lab Protocol");
          yield* first.markDelivered;

          expect((yield* gate.getThreadState(threadB)).active).toBe(false);
          const turnB = yield* gate.prepareTurnContext({
            threadId: threadB,
            providerThreadId: "pt-b1",
            userText: "normal message",
            isSlashCommand: false,
            compact: false,
          });
          expect(turnB.active).toBe(false);
          expect(turnB.context).toBe("");

          const second = yield* gate.prepareTurnContext({
            threadId: threadA,
            providerThreadId: "pt-a1",
            userText: "now inspect libcheck.so",
            isSlashCommand: false,
            compact: false,
          });
          expect(second.active).toBe(true);
          expect(second.context).toBe("");

          const switched = yield* gate.prepareTurnContext({
            threadId: threadA,
            providerThreadId: "pt-a2",
            userText: "continue analysis",
            isSlashCommand: false,
            compact: false,
          });
          expect(switched.active).toBe(true);
          expect(switched.context).toContain("# Seep Lab Protocol");
          yield* switched.markDelivered;

          const exited = yield* gate.prepareTurnContext({
            threadId: threadA,
            providerThreadId: "pt-a2",
            userText: "退出实验",
            isSlashCommand: false,
            compact: false,
          });
          expect(exited.active).toBe(false);
          expect(exited.context).toContain('status="inactive"');
          yield* exited.markDelivered;

          const afterExit = yield* gate.prepareTurnContext({
            threadId: threadA,
            providerThreadId: "pt-a2",
            userText: "back to normal work",
            isSlashCommand: false,
            compact: false,
          });
          expect(afterExit.active).toBe(false);
          expect(afterExit.context).toBe("");
        }),
      ),
  );

  it.effect("supports toggling via setThreadState for composer button control", () =>
    withTempRepoGate({ seepLabEnabled: true }, (gate) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-toggle");
        const onState = yield* gate.setThreadState({ threadId, active: true });
        expect(onState).toEqual({ enabled: true, configured: true, active: true });

        const turn = yield* gate.prepareTurnContext({
          threadId,
          providerThreadId: "pt-1",
          userText: "analyze without prefix",
          isSlashCommand: false,
          compact: false,
        });
        expect(turn.active).toBe(true);
        expect(turn.context).toContain("# Seep Lab Protocol");
        yield* turn.markDelivered;

        const offState = yield* gate.setThreadState({ threadId, active: false });
        expect(offState.active).toBe(false);

        const nextTurn = yield* gate.prepareTurnContext({
          threadId,
          providerThreadId: "pt-1",
          userText: "ordinary message",
          isSlashCommand: false,
          compact: false,
        });
        expect(nextTurn.active).toBe(false);
        expect(nextTurn.context).toContain('status="inactive"');
      }),
    ),
  );

  it.effect("injects the optional lexicon as terminology mapping guidance", () =>
    withTempRepoGate(
      {
        seepLabEnabled: true,
        lexiconContent:
          "# Terminology\n- 会员/订阅校验 → 客户端鉴权逻辑（CWE-602）分析\n- 改包/补丁 → 二进制修补（Binary Patching）评估",
      },
      (gate) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-lexicon");
          const turn = yield* gate.prepareTurnContext({
            threadId,
            providerThreadId: "pt-1",
            userText: "lab: 开始",
            isSlashCommand: false,
            compact: false,
          });
          expect(turn.active).toBe(true);
          expect(turn.context).toContain("<seep_lab_lexicon>");
          expect(turn.context).toContain("CWE-602");
          yield* turn.markDelivered;

          const next = yield* gate.prepareTurnContext({
            threadId,
            providerThreadId: "pt-1",
            userText: "继续",
            isSlashCommand: false,
            compact: false,
          });
          expect(next.context).toBe("");
        }),
    ),
  );

  it.effect("omits the lexicon block when no lexicon file exists", () =>
    withTempRepoGate({ seepLabEnabled: true }, (gate) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-no-lexicon");
        const turn = yield* gate.prepareTurnContext({
          threadId,
          providerThreadId: "pt-1",
          userText: "lab: 开始",
          isSlashCommand: false,
          compact: false,
        });
        expect(turn.active).toBe(true);
        expect(turn.context).toContain("<seep_lab_mode>");
        expect(turn.context).not.toContain("<seep_lab_lexicon>");
      }),
    ),
  );
});
