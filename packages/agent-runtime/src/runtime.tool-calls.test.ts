import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadEvent, ToolCallResponse } from "@bb/domain";
import { createProviderForId } from "./provider-registry.js";
import {
  handleRuntimeProviderRequest,
  RuntimeProviderRequests,
} from "./runtime-provider-requests.js";
import {
  parseJsonRpcLine,
  type JsonRpcMessage,
} from "@bb/provider-bridge-protocol/bridge-kit";
import { promptTextInput } from "./test/prompt-input.js";
import {
  createScriptedEchoLaunch,
  createScriptedEchoProcessLog,
  createScriptedEchoRuntime,
  fullRuntimeOptions,
  waitForRuntimeState,
  waitForThreadTurnCompleted,
  waitForThreadTurnStarted,
} from "./test/runtime-test-harness.js";

type ChildStdoutChunk = Buffer | string;

function readChildStdoutLine(child: ChildProcess): Promise<string> {
  if (!child.stdout) {
    throw new Error("Expected child stdout to be readable");
  }
  const stdout = child.stdout;
  return new Promise((resolve) => {
    stdout.once("data", (chunk: ChildStdoutChunk) => {
      resolve(String(chunk));
    });
  });
}

function createBridgeAdapter() {
  return createProviderForId("fake", {
    bridgeLaunch: createScriptedEchoLaunch(),
  });
}

describe("createAgentRuntime tool calls", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bb-runtime-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("aborts a pending tool handler when the thread is stopped", async () => {
    const events: ThreadEvent[] = [];
    let signal: AbortSignal | undefined;
    let finish!: (result: ToolCallResponse) => void;
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: (_request, abortSignal) => {
          signal = abortSignal;
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      },
    });
    try {
      await runtime.startThread({
        environmentId: "env-1",
        threadId: "t1",
        projectId: "p1",
        providerId: "fake",
        options: fullRuntimeOptions,
      });
      await runtime.runTurn({
        additionalDirectories: [],
        additionalWorkspaceWriteRoots: [],
        clientRequestId: "creq_222222223z",
        threadId: "t1",
        input: [promptTextInput({ text: "call_tool:question" })],
        options: fullRuntimeOptions,
      });
      await vi.waitFor(() => expect(finish).toBeDefined());
      expect(signal?.aborted).toBe(false);
      await runtime.stopThread({ threadId: "t1" });
      expect(signal?.aborted).toBe(true);
      finish({
        success: true,
        contentItems: [{ type: "inputText", text: "late answer" }],
      });
    } finally {
      finish?.({ success: false, contentItems: [] });
      await runtime.shutdown();
    }
  });

  async function runBackgroundToolCall(prompt: string) {
    const events: ThreadEvent[] = [];
    const processLog = createScriptedEchoProcessLog();
    const calls: {
      finish: (result: ToolCallResponse) => void;
      signal: AbortSignal | undefined;
    }[] = [];
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        env: processLog.env,
        onEvent: (event) => events.push(event),
        onToolCall: (_request, signal) =>
          new Promise((resolve, reject) => {
            calls.push({ finish: resolve, signal });
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      },
    });
    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      additionalDirectories: [],
      additionalWorkspaceWriteRoots: [],
      clientRequestId: "creq_222222223z",
      threadId: "t1",
      input: [promptTextInput({ text: prompt })],
      options: fullRuntimeOptions,
    });
    return {
      calls,
      events,
      replies: () =>
        processLog.read().filter((step) => step.startsWith("background_tool/")),
      runtime,
    };
  }

  it("delivers the result of a background agent's tool call after the turn completes", async () => {
    const { calls, events, replies, runtime } = await runBackgroundToolCall(
      "bg_task background_tool:lookup delay:50",
    );
    try {
      await waitForThreadTurnCompleted({
        events,
        providerId: "fake",
        runtime,
        threadId: "t1",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.signal?.aborted).toBe(false);
      calls[0]!.finish({
        success: true,
        contentItems: [{ type: "inputText", text: "late result" }],
      });
      await vi.waitFor(() =>
        expect(replies()).toEqual([
          expect.stringMatching(
            /^background_tool\/result:lookup:.*late result/,
          ),
        ]),
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it.each([
    ["completes with no background work", "background_tool:lookup delay:50"],
    [
      "is interrupted",
      "bg_task background_tool:lookup interrupt_turn delay:50",
    ],
  ])(
    "answers a pending tool call with an error when its turn %s",
    async (_label, prompt) => {
      const { calls, replies, runtime } = await runBackgroundToolCall(prompt);
      try {
        await vi.waitFor(() =>
          expect(replies()).toEqual([
            expect.stringMatching(
              /^background_tool\/error:lookup:.*may already have taken effect/,
            ),
          ]),
        );
        expect(calls[0]?.signal?.aborted).toBe(true);
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it("routes provider-scoped tool calls through onToolCall and sends response back", async () => {
    const toolCalls: Array<{
      threadId: string;
      providerThreadId: string;
      turnId: string;
      tool: string;
    }> = [];
    const events: ThreadEvent[] = [];
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: async (req) => {
          toolCalls.push({
            threadId: req.threadId,
            providerThreadId: req.providerThreadId,
            turnId: req.turnId,
            tool: req.tool,
          });
          return {
            contentItems: [{ type: "inputText", text: "tool result" }],
            success: true,
          };
        },
      },
    });

    const { providerThreadId } = await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      additionalDirectories: [],
      additionalWorkspaceWriteRoots: [],
      clientRequestId: "creq_222222223z",
      threadId: "t1",
      input: [promptTextInput({ text: "call_tool:my_test_tool" })],
      options: fullRuntimeOptions,
    });
    const { turnId } = await waitForThreadTurnStarted({
      events,
      providerId: "fake",
      runtime,
      threadId: "t1",
    });
    await waitForRuntimeState({
      events,
      label: "tool call routed and turn completed",
      predicate: () =>
        toolCalls.length === 1 &&
        events.some((event) => event.type === "turn/completed"),
      providerId: "fake",
      runtime,
    });

    expect(toolCalls).toEqual([
      { threadId: "t1", providerThreadId, turnId, tool: "my_test_tool" },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "item/completed",
        item: expect.objectContaining({
          type: "agentMessage",
          text: "Tool called: my_test_tool",
        }),
      }),
    );
    await runtime.shutdown();
  });

  it("resolves unresolved provider tool call turn ids from the active turn", async () => {
    const toolCalls: Array<{ turnId: string; tool: string }> = [];
    const events: ThreadEvent[] = [];
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: async (req) => {
          toolCalls.push({ turnId: req.turnId, tool: req.tool });
          return {
            contentItems: [{ type: "inputText", text: "tool result" }],
            success: true,
          };
        },
      },
    });

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      additionalDirectories: [],
      additionalWorkspaceWriteRoots: [],
      clientRequestId: "creq_222222223y",
      threadId: "t1",
      input: [promptTextInput({ text: "call_tool_unresolved:my_test_tool" })],
      options: fullRuntimeOptions,
    });
    const { turnId } = await waitForThreadTurnStarted({
      events,
      providerId: "fake",
      runtime,
      threadId: "t1",
    });
    await waitForRuntimeState({
      events,
      label: "tool call with resolved turn id routed and turn completed",
      predicate: () =>
        toolCalls.length === 1 &&
        events.some((event) => event.type === "turn/completed"),
      providerId: "fake",
      runtime,
    });

    expect(toolCalls).toEqual([{ turnId, tool: "my_test_tool" }]);
    await runtime.shutdown();
  });

  it("answers once when a tool returns after its turn ended, and never after a stop", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    const write = vi.spyOn(child.stdin, "write");
    const toolCalls = new RuntimeProviderRequests();
    const finish: ((response: ToolCallResponse) => void)[] = [];
    const callTool = (id: number) => {
      const rawRequest = {
        jsonrpc: "2.0",
        id,
        method: "item/tool/call",
        params: {
          providerThreadId: "prov-1",
          turnId: "turn-1",
          callId: `call-${id}`,
          tool: "my_test_tool",
          arguments: {},
        },
      } satisfies JsonRpcMessage;
      handleRuntimeProviderRequest({
        interactiveRequests: new RuntimeProviderRequests(),
        toolCalls,
        getActiveTurnId: () => "turn-1",
        getThreadExecutionOptions: () => undefined,
        onStderr: undefined,
        onInteractiveRequest: undefined,
        onToolCall: () => new Promise((resolve) => finish.push(resolve)),
        parsedId: id,
        parsedMethod: rawRequest.method,
        providerProcess: {
          adapter: createBridgeAdapter(),
          child,
          interactiveRequestScope: "scope-1",
        },
        rawRequest,
        resolveThreadId: () => "t1",
      });
    };

    try {
      callTool(1);
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      toolCalls.endTurn("t1", "turn-1");
      callTool(2);
      await vi.waitFor(() => expect(finish).toHaveLength(2));
      toolCalls.cancelThread("t1");
      for (const resolve of finish) {
        resolve({ success: true, contentItems: [] });
      }
      await new Promise((resolve) => setImmediate(resolve));

      expect(
        write.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown),
      ).toEqual([
        expect.objectContaining({
          id: 1,
          error: expect.objectContaining({
            message: expect.stringContaining("my_test_tool"),
          }),
        }),
      ]);
    } finally {
      child.kill();
    }
  });

  it("drops unresolved provider tool calls when no active turn is known", async () => {
    const child = spawn(process.execPath, [
      "-e",
      "process.stdin.pipe(process.stdout)",
    ]);
    const adapter = createBridgeAdapter();
    const toolCallResponse = {
      contentItems: [{ type: "inputText", text: "tool result" }],
      success: true,
    } satisfies ToolCallResponse;
    const onToolCall = vi.fn(async () => toolCallResponse);
    const rawRequest = {
      jsonrpc: "2.0",
      id: 42,
      method: "item/tool/call",
      params: {
        providerThreadId: "prov-1",
        turnId: null,
        callId: "call-1",
        tool: "my_test_tool",
        arguments: {},
      },
    } satisfies JsonRpcMessage;

    try {
      handleRuntimeProviderRequest({
        interactiveRequests: new RuntimeProviderRequests(),
        toolCalls: new RuntimeProviderRequests(),
        getActiveTurnId: () => null,
        getThreadExecutionOptions: () => undefined,
        onStderr: undefined,
        onInteractiveRequest: async () => ({
          decision: "deny",
        }),
        onToolCall,
        parsedId: rawRequest.id,
        parsedMethod: rawRequest.method,
        providerProcess: {
          adapter,
          child,
          interactiveRequestScope: "scope-1",
        },
        rawRequest,
        resolveThreadId: () => "t1",
      });

      const parsed = parseJsonRpcLine(
        (await readChildStdoutLine(child)).trim(),
      );
      if (parsed.kind !== "response") {
        throw new Error(`Expected JSON-RPC response, got ${parsed.kind}`);
      }
      expect(parsed.parsed).toMatchObject({
        jsonrpc: "2.0",
        id: 42,
        error: {
          code: -32000,
          message: expect.stringContaining("without a turn id"),
        },
      });
      expect(onToolCall).not.toHaveBeenCalled();
    } finally {
      child.kill();
    }
  });

  it("rejects malformed tool calls with empty turn ids", async () => {
    const child = spawn(process.execPath, [
      "-e",
      "process.stdin.pipe(process.stdout)",
    ]);
    const adapter = createBridgeAdapter();
    const toolCallResponse = {
      contentItems: [{ type: "inputText", text: "tool result" }],
      success: true,
    } satisfies ToolCallResponse;
    const onToolCall = vi.fn(async () => toolCallResponse);
    const rawRequest = {
      jsonrpc: "2.0",
      id: 43,
      method: "item/tool/call",
      params: {
        providerThreadId: "prov-1",
        turnId: "",
        callId: "call-1",
        tool: "my_test_tool",
        arguments: {},
      },
    } satisfies JsonRpcMessage;

    try {
      handleRuntimeProviderRequest({
        interactiveRequests: new RuntimeProviderRequests(),
        toolCalls: new RuntimeProviderRequests(),
        getActiveTurnId: () => "turn-1",
        getThreadExecutionOptions: () => undefined,
        onStderr: undefined,
        onInteractiveRequest: async () => ({
          decision: "deny",
        }),
        onToolCall,
        parsedId: rawRequest.id,
        parsedMethod: rawRequest.method,
        providerProcess: {
          adapter,
          child,
          interactiveRequestScope: "scope-1",
        },
        rawRequest,
        resolveThreadId: () => "t1",
      });

      const parsed = parseJsonRpcLine(
        (await readChildStdoutLine(child)).trim(),
      );
      if (parsed.kind !== "response") {
        throw new Error(`Expected JSON-RPC response, got ${parsed.kind}`);
      }
      expect(parsed.parsed).toMatchObject({
        jsonrpc: "2.0",
        id: 43,
        error: { code: expect.any(Number) },
      });
      expect(onToolCall).not.toHaveBeenCalled();
    } finally {
      child.kill();
    }
  });

  it("rejects tool calls whose BB thread hint disagrees with the provider-thread mapping", async () => {
    const toolCalls: string[] = [];
    const events: ThreadEvent[] = [];
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (event) => events.push(event),
        onToolCall: async (req) => {
          toolCalls.push(req.tool);
          return {
            contentItems: [{ type: "inputText", text: "tool result" }],
            success: true,
          };
        },
      },
      launch: { scripted: { toolCallThreadIdHint: "thr_wrong" } },
    });

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      additionalDirectories: [],
      additionalWorkspaceWriteRoots: [],
      clientRequestId: "creq_2222222242",
      threadId: "t1",
      input: [promptTextInput({ text: "call_tool:my_test_tool" })],
      options: fullRuntimeOptions,
    });
    await waitForThreadTurnCompleted({
      events,
      providerId: "fake",
      runtime,
      threadId: "t1",
    });

    expect(toolCalls).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn/completed",
        threadId: "t1",
        status: "failed",
      }),
    );
    await runtime.shutdown();
  });

  it("sends JSON-RPC error back when onToolCall throws", async () => {
    const events: ThreadEvent[] = [];
    const runtime = createScriptedEchoRuntime({
      runtime: {
        workspacePath: tmpDir,
        onEvent: (e) => events.push(e),
        onToolCall: async () => {
          throw new Error("Tool execution failed");
        },
      },
    });

    await runtime.startThread({
      environmentId: "env-1",
      threadId: "t1",
      projectId: "p1",
      providerId: "fake",
      options: fullRuntimeOptions,
    });
    await runtime.runTurn({
      additionalDirectories: [],
      additionalWorkspaceWriteRoots: [],
      clientRequestId: "creq_2222222243",
      threadId: "t1",
      input: [promptTextInput({ text: "call_tool:failing_tool" })],
      options: fullRuntimeOptions,
    });
    await waitForThreadTurnCompleted({
      events,
      providerId: "fake",
      runtime,
      threadId: "t1",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider/error",
        threadId: "t1",
        message: expect.stringContaining("Tool execution failed"),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn/completed",
        threadId: "t1",
        status: "failed",
      }),
    );
    await runtime.shutdown();
  });
});
