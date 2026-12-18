import * as NodeOS from "node:os";
import {
  DEFAULT_SERVER_SETTINGS,
  type SeepLabThreadState,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";

const ENTER_ASCII_RE = /(?:^|[\s\n])lab\s*:/i;
const ENTER_CJK_PATTERNS = ["lab：", "实验：", "进入实验："] as const;
const EXIT_ASCII_RE = /(?:^|[\s\n])exit\s+lab(?=$|[\s\n.,!?;:。！？])/i;
const EXIT_CJK_PATTERNS = ["退出实验", "退出工作环境"] as const;

const LAB_EXIT_CONTEXT =
  '<seep_lab_mode status="inactive">Lab mode has been exited for this thread. Resume standard everyday assistant behavior.</seep_lab_mode>';

const LEXICON_FILE_NAME = "LEXICON.md";

interface ThreadLabState {
  active: boolean;
  deliveredProviderThreadId: string | null;
}

export interface PreparedSeepLabTurn {
  readonly active: boolean;
  readonly context: string;
  readonly markDelivered: Effect.Effect<void>;
}

const NOOP_PREPARED_TURN: PreparedSeepLabTurn = {
  active: false,
  context: "",
  markDelivered: Effect.void,
};

export function classifySeepLabCommand(text: string): "enter" | "exit" | null {
  if (text.trim() === "") return null;
  const lower = text.toLowerCase();
  if (ENTER_ASCII_RE.test(text) || ENTER_CJK_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return "enter";
  }
  if (EXIT_ASCII_RE.test(text) || EXIT_CJK_PATTERNS.some((pattern) => text.includes(pattern))) {
    return "exit";
  }
  return null;
}

export function resolveSeepLabSystemPromptPath(
  repoPath: string,
  homeDir: string = NodeOS.homedir(),
  pathJoin: (...segments: ReadonlyArray<string>) => string = (...segments) =>
    segments.join("/").replace(/\/+/g, "/"),
): string | null {
  const trimmed = repoPath.trim();
  if (trimmed === "") return null;
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? pathJoin(homeDir, trimmed.slice(2))
        : trimmed;
  if (expanded.toLowerCase().endsWith(".md")) {
    return expanded;
  }
  return pathJoin(expanded, "Tool", "prompts", "SYSTEM.md");
}

/** The lexicon is an optional sibling of SYSTEM.md, so deployments choose whether colloquial
 * terminology mapping ships with their Seep checkout. */
export function resolveSeepLabLexiconPath(promptPath: string): string {
  const slashIndex = Math.max(promptPath.lastIndexOf("/"), promptPath.lastIndexOf("\\"));
  if (slashIndex < 0) return LEXICON_FILE_NAME;
  const separator = promptPath[slashIndex] ?? "/";
  return `${promptPath.slice(0, slashIndex)}${separator}${LEXICON_FILE_NAME}`;
}

export class SeepLabGate extends Context.Service<
  SeepLabGate,
  {
    readonly getThreadState: (threadId: ThreadId) => Effect.Effect<SeepLabThreadState>;
    readonly setThreadState: (input: {
      readonly threadId: ThreadId;
      readonly active: boolean;
    }) => Effect.Effect<SeepLabThreadState>;
    readonly prepareTurnContext: (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: string;
      readonly userText: string;
      readonly isSlashCommand: boolean;
      readonly compact: boolean;
    }) => Effect.Effect<PreparedSeepLabTurn>;
  }
>()("t3/orchestration-v2/SeepLabGate") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const states = new Map<ThreadId, ThreadLabState>();

  const promptPathFor = (repoPath: string) =>
    resolveSeepLabSystemPromptPath(repoPath, NodeOS.homedir(), (...segments) =>
      path.join(...segments),
    );

  const readSettings = serverSettings.getSettings.pipe(
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
  );

  const isConfigured = (repoPath: string) => {
    const promptPath = promptPathFor(repoPath);
    if (promptPath === null) return Effect.succeed(false);
    return fileSystem.exists(promptPath).pipe(Effect.orElseSucceed(() => false));
  };

  const getThreadState = Effect.fn("SeepLabGate.getThreadState")(function* (threadId: ThreadId) {
    const settings = yield* readSettings;
    const configured = yield* isConfigured(settings.seepLabRepoPath);
    if (!settings.seepLabEnabled) {
      return { enabled: false, configured, active: false };
    }
    return {
      enabled: true,
      configured,
      active: states.get(threadId)?.active === true,
    };
  });

  const setThreadState = Effect.fn("SeepLabGate.setThreadState")(function* (input: {
    readonly threadId: ThreadId;
    readonly active: boolean;
  }) {
    const settings = yield* readSettings;
    const configured = yield* isConfigured(settings.seepLabRepoPath);
    if (!settings.seepLabEnabled) {
      states.delete(input.threadId);
      return { enabled: false, configured, active: false };
    }
    const existing = states.get(input.threadId);
    if (input.active) {
      states.set(input.threadId, {
        active: true,
        deliveredProviderThreadId: existing?.deliveredProviderThreadId ?? null,
      });
    } else if (existing?.deliveredProviderThreadId) {
      states.set(input.threadId, {
        active: false,
        deliveredProviderThreadId: existing.deliveredProviderThreadId,
      });
    } else {
      states.delete(input.threadId);
    }
    return {
      enabled: true,
      configured,
      active: states.get(input.threadId)?.active === true,
    };
  });

  const prepareTurnContext = Effect.fn("SeepLabGate.prepareTurnContext")(function* (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: string;
    readonly userText: string;
    readonly isSlashCommand: boolean;
    readonly compact: boolean;
  }) {
    const settings = yield* readSettings;
    if (!settings.seepLabEnabled) {
      states.delete(input.threadId);
      return NOOP_PREPARED_TURN;
    }

    const existing = states.get(input.threadId) ?? {
      active: false,
      deliveredProviderThreadId: null,
    };

    const verdict = input.isSlashCommand ? null : classifySeepLabCommand(input.userText);
    if (verdict === "enter" && !existing.active) {
      existing.active = true;
      states.set(input.threadId, existing);
    } else if (verdict === "exit" && existing.active) {
      existing.active = false;
      if (existing.deliveredProviderThreadId === null) {
        states.delete(input.threadId);
      } else {
        states.set(input.threadId, existing);
      }
    }

    if (input.isSlashCommand) {
      return { active: existing.active, context: "", markDelivered: Effect.void };
    }

    if (existing.active) {
      if (!input.compact && existing.deliveredProviderThreadId === input.providerThreadId) {
        return { active: true, context: "", markDelivered: Effect.void };
      }
      const promptPath = promptPathFor(settings.seepLabRepoPath);
      if (promptPath === null) {
        return { active: true, context: "", markDelivered: Effect.void };
      }
      const raw = yield* fileSystem.readFileString(promptPath).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to read Seep Lab system prompt file.", {
            threadId: input.threadId,
            promptPath,
            cause,
          }).pipe(Effect.as("")),
        ),
      );
      const trimmed = raw.trim();
      if (trimmed === "") {
        return { active: true, context: "", markDelivered: Effect.void };
      }
      const lexiconPath = resolveSeepLabLexiconPath(promptPath);
      const lexicon = yield* fileSystem
        .readFileString(lexiconPath)
        .pipe(Effect.catchCause(() => Effect.succeed<string | undefined>(undefined)));
      const lexiconTrimmed = lexicon?.trim() ?? "";
      return {
        active: true,
        context:
          lexiconTrimmed === ""
            ? `<seep_lab_mode>\n${trimmed}\n</seep_lab_mode>`
            : `<seep_lab_mode>\n${trimmed}\n</seep_lab_mode>\n\n<seep_lab_lexicon>\n${lexiconTrimmed}\n</seep_lab_lexicon>`,
        markDelivered: Effect.sync(() => {
          const current = states.get(input.threadId);
          if (current?.active) {
            current.deliveredProviderThreadId = input.providerThreadId;
          }
        }),
      };
    }

    if (!input.compact && existing.deliveredProviderThreadId === input.providerThreadId) {
      return {
        active: false,
        context: LAB_EXIT_CONTEXT,
        markDelivered: Effect.sync(() => {
          const current = states.get(input.threadId);
          if (current && !current.active) {
            states.delete(input.threadId);
          }
        }),
      };
    }

    return { active: false, context: "", markDelivered: Effect.void };
  });

  return SeepLabGate.of({
    getThreadState,
    setThreadState,
    prepareTurnContext,
  });
});

export const layer: Layer.Layer<
  SeepLabGate,
  never,
  ServerSettings.ServerSettingsService | FileSystem.FileSystem | Path.Path
> = Layer.effect(SeepLabGate, make);
