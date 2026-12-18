// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test spins up a mock upstream HTTP server.
import * as NodeHttp from "node:http";
import * as Effect from "effect/Effect";
import { assert, describe, it } from "@effect/vitest";

import {
  ChatToResponsesStreamTranslator,
  responsesRequestToChatRequest,
  startSub2ApiChatBridge,
  stripToolsFromChatRequest,
  Sub2ApiChatBridgeError,
} from "./sub2ApiChatBridge.ts";

describe("sub2ApiChatBridge", () => {
  it("merges system/developer prompts and consecutive user inputs and translates function + custom tools", () => {
    const translated = responsesRequestToChatRequest({
      model: "e2ee-gemma-4-26b-a4b-uncensored-p",
      instructions: "Top instructions",
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "Dev rules" }],
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Context block" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
        {
          type: "custom_tool_call",
          call_id: "call_patch",
          name: "apply_patch",
          input: "*** Begin Patch\n*** End Patch",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_patch",
          output: "Applied",
        },
      ],
      tools: [
        {
          type: "function",
          name: "exec_command",
          description: "Run shell command",
          parameters: { type: "object", properties: { cmd: { type: "string" } } },
        },
        {
          type: "custom",
          name: "apply_patch",
          description: "Apply patch",
        },
        {
          type: "web_search",
        },
      ],
      stream: true,
    });

    assert.equal(translated.model, "e2ee-gemma-4-26b-a4b-uncensored-p");
    assert.equal(translated.stream, true);
    assert.isTrue(translated.customToolNames.has("apply_patch"));

    const messages = translated.chatBody.messages as Array<Record<string, unknown>>;
    assert.equal(messages.length, 4);
    assert.deepEqual(messages[0], { role: "system", content: "Top instructions\n\nDev rules" });
    assert.deepEqual(messages[1], { role: "user", content: "Context block\n\nHello" });
    assert.equal(messages[2]?.role, "assistant");
    assert.equal(messages[3]?.role, "tool");
    assert.equal(messages[3]?.tool_call_id, "call_patch");

    const tools = translated.chatBody.tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 2);

    const stripped = stripToolsFromChatRequest(translated.chatBody);
    assert.isUndefined(stripped.tools);
    assert.isUndefined(stripped.stream_options);
    const strippedMessages = stripped.messages as Array<Record<string, unknown>>;
    assert.isFalse(strippedMessages.some((m) => m.role === "tool"));
  });

  it("translates streamed reasoning, text, function calls, and custom tool calls into Responses SSE events", () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const translator = new ChatToResponsesStreamTranslator({
      model: "deepseek-v4-pro",
      customToolNames: new Set(["apply_patch"]),
      emit: (type, payload) => {
        events.push({ type, payload });
      },
    });

    translator.pushChunk({
      choices: [{ delta: { reasoning_content: "Think..." } }],
    });
    translator.pushChunk({
      choices: [{ delta: { content: "Hello " } }],
    });
    translator.pushChunk({
      choices: [{ delta: { content: "world" } }],
    });
    translator.pushChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "exec_command", arguments: '{"cmd":' },
              },
            ],
          },
        },
      ],
    });
    translator.pushChunk({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }],
          },
        },
      ],
    });
    translator.pushChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 1,
                id: "call_2",
                function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch"}' },
              },
            ],
          },
        },
      ],
    });
    translator.pushChunk({
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
    });

    const completed = translator.finish();
    const output = completed.output as Array<Record<string, unknown>>;
    assert.deepEqual(
      output.map((item) => item.type),
      ["reasoning", "message", "function_call", "custom_tool_call"],
    );
    assert.equal(output[2]?.arguments, '{"cmd":"ls"}');
    assert.equal(output[3]?.input, "*** Begin Patch");
    assert.equal((completed.usage as Record<string, unknown>).input_tokens, 100);
    assert.equal(events[0]?.type, "response.created");
    assert.equal(events[events.length - 1]?.type, "response.completed");
  });

  it("parses Gemma 4 and XML inline tool calls streamed across arbitrary chunk boundaries", () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const translator = new ChatToResponsesStreamTranslator({
      model: "e2ee-gemma-4-26b-a4b-uncensored-p",
      customToolNames: new Set(["apply_patch"]),
      knownToolNames: new Set(["shell", "apply_patch"]),
      emit: (type, payload) => {
        events.push({ type, payload });
      },
    });

    const full =
      '好的，我来读取。\n\n<|tool_call>call:shell:{"command":["cat","/tmp/a.md"]}<tool_call|>' +
      '<|tool_call>call:apply_patch:{input:<|"|>*** Begin Patch<|"|>}<tool_call|>' +
      '<tool_call>{"name":"shell","arguments":{"command":["ls"]}}</tool_call>' +
      '<tool_call>{"name":"unknown_tool","arguments":{}}</tool_call>';

    // Feed 3 characters at a time to exercise prefix buffering across chunk boundaries.
    for (let i = 0; i < full.length; i += 3) {
      translator.pushChunk({
        choices: [{ delta: { content: full.slice(i, i + 3) } }],
      });
    }

    const completed = translator.finish();
    const output = completed.output as Array<Record<string, unknown>>;
    const messages = output.filter((item) => item.type === "message");
    const functionCalls = output.filter((item) => item.type === "function_call");
    const customCalls = output.filter((item) => item.type === "custom_tool_call");

    assert.equal(functionCalls.length, 2);
    assert.equal(functionCalls[0]?.name, "shell");
    assert.equal(functionCalls[0]?.arguments, '{"command":["cat","/tmp/a.md"]}');
    assert.equal(functionCalls[1]?.name, "shell");
    assert.equal(functionCalls[1]?.arguments, '{"command":["ls"]}');

    assert.equal(customCalls.length, 1);
    assert.equal(customCalls[0]?.name, "apply_patch");
    assert.equal(customCalls[0]?.input, "*** Begin Patch");

    // Known tool calls must not leak into message text, while unknown prose stays intact.
    const messageText = messages
      .flatMap((m) =>
        (m.content as Array<Record<string, unknown>>).map((p) => String(p.text ?? "")),
      )
      .join("");
    assert.include(messageText, "好的，我来读取。");
    assert.notInclude(messageText, "<|tool_call>");
    assert.include(messageText, "unknown_tool");
  });

  it.effect("retries without tools when upstream chat endpoint rejects tool definitions", () =>
    Effect.gen(function* () {
      const seenBodies: Array<Record<string, unknown>> = [];
      const upstream = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server, Sub2ApiChatBridgeError>((resume) => {
          const server = NodeHttp.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (chunk: Buffer) => chunks.push(chunk));
            req.on("end", () => {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
                string,
                unknown
              >;
              seenBodies.push(body);
              if (body.tools) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    error: {
                      message: "This request was rejected. Check its inputs and retry.",
                      type: "invalid_request_error",
                      code: "request_rejected",
                    },
                  }),
                );
                return;
              }
              res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
              res.write(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi there!" } }] })}\n\n`,
              );
              res.write("data: [DONE]\n\n");
              res.end();
            });
          });
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
            server.closeAllConnections?.();
          }),
      );
      const addr = upstream.address();
      assert.isTrue(addr !== null && typeof addr !== "string");
      if (!addr || typeof addr === "string") return;

      const bridge = yield* startSub2ApiChatBridge({
        upstreamUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: "sk-upstream-test",
      });

      const response = yield* Effect.promise(() =>
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Exercises the loopback HTTP bridge directly as Codex does.
        globalThis.fetch(`${bridge.baseUrl}/v1/responses`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${bridge.localToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "e2ee-gemma-4-26b-a4b-uncensored-p",
            input: "你好",
            tools: [{ type: "function", name: "exec_command", parameters: { type: "object" } }],
            stream: true,
          }),
        }),
      );
      const sseText = yield* Effect.promise(() => response.text());
      assert.equal(response.status, 200);
      assert.equal(seenBodies.length, 2);
      assert.isDefined(seenBodies[0]?.tools);
      assert.isUndefined(seenBodies[1]?.tools);
      assert.include(sseText, "event: response.output_text.delta");
      assert.include(sseText, "Hi there!");
      assert.include(sseText, "event: response.completed");
    }).pipe(Effect.scoped),
  );
});
