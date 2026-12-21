import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { piMessageForkCheckpoint } from "../message-fork.js";
import {
  FULL_PERMISSION_OPTIONS,
  type FakePiBridgeHarness,
  startFakePiBridge,
} from "./test-support.js";

let harness: FakePiBridgeHarness;
let sessionDir: string;

beforeEach(async () => {
  harness = await startFakePiBridge({
    prefix: "bb-pi-checkpoint-fork-",
    initialize: true,
  });
  sessionDir = harness.sessionDir;
  mkdirSync(sessionDir, { recursive: true });
}, 30_000);

afterEach(async () => {
  await harness.teardown();
}, 30_000);

function assistant(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-responses",
    provider: "fake-provider",
    model: "fake-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp,
  };
}

it("branches the source session at the checkpoint and leaves the source untouched", async () => {
  const source = SessionManager.create(harness.workspaceDir, sessionDir);
  source.appendMessage({
    role: "user",
    content: "first question",
    timestamp: 1,
  });
  const checkpointId = source.appendMessage(assistant("first answer", 2));
  source.appendMessage({
    role: "user",
    content: "second question",
    timestamp: 3,
  });
  source.appendMessage(assistant("second answer", 4));
  const sourceFile = join(sessionDir, "thr_ckpt_src.jsonl");
  copyFileSync(source.getSessionFile()!, sourceFile);
  const sourceBefore = readFileSync(sourceFile, "utf8");

  const fork = await harness.request(1, "thread/fork", {
    threadId: "thr_ckpt_fork",
    cwd: harness.workspaceDir,
    sourceProviderThreadId: "thr_ckpt_src",
    sourceProviderCheckpointId: checkpointId,
    options: {
      ...FULL_PERMISSION_OPTIONS,
      envVars: { FAKE_PI_ENV_MARKER: "from-fork" },
    },
    instructionMode: "append",
  });
  expect(fork.result).toMatchObject({
    providerThreadId: "thr_ckpt_fork",
    sessionRestorable: true,
  });

  const forkFile = join(sessionDir, "thr_ckpt_fork.jsonl");
  expect(existsSync(forkFile)).toBe(true);
  const forked = SessionManager.open(
    forkFile,
    sessionDir,
    harness.workspaceDir,
  );
  const texts = forked
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => {
      const message = (entry as { message: { role: string; content: unknown } })
        .message;
      return `${message.role}:${typeof message.content === "string" ? message.content : (message.content as { text: string }[]).map((c) => c.text).join("")}`;
    });
  expect(texts).toEqual(["user:first question", "assistant:first answer"]);
  expect(forked.getLeafId()).toBe(checkpointId);
  const next = await harness.request(2, "turn/start", {
    threadId: "thr_ckpt_fork",
    providerThreadId: "thr_ckpt_fork",
    clientRequestId: "creq_abcdefghi2",
    input: [{ type: "text", text: "Continue", mentions: [] }],
    options: FULL_PERMISSION_OPTIONS,
  });
  expect(next.error).toBeUndefined();
  await harness.waitForTurnBoundary("thr_ckpt_fork");
  expect(harness.messages.some((m) => m.method === "session/replaced")).toBe(
    false,
  );
  expect(readFileSync(sourceFile, "utf8")).toBe(sourceBefore);
}, 30_000);

it("branches old Pi sessions at individual replies and before user inputs, including a steer", async () => {
  const source = SessionManager.create(harness.workspaceDir, sessionDir);
  source.appendThinkingLevelChange("medium");
  source.appendMessage({ role: "user", content: "first", timestamp: 1 });
  const first = source.appendMessage(assistant("previous", 2));
  source.appendMessage({ role: "user", content: "question", timestamp: 3 });
  const intermediate = source.appendMessage(assistant("same", 4));
  const toolOnly = source.appendMessage({
    ...assistant("", 5),
    content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
    stopReason: "toolUse",
  });
  const result = source.appendMessage({
    role: "toolResult",
    toolCallId: "call",
    toolName: "read",
    content: [{ type: "text", text: "tool result" }],
    isError: false,
    timestamp: 6,
  });
  source.appendMessage({ role: "user", content: "steer", timestamp: 7 });
  const last = source.appendMessage(assistant("same", 8));
  source.appendMessage({ role: "user", content: "later", timestamp: 9 });
  source.appendMessage(assistant("later answer", 10));
  const file = join(sessionDir, "thr_history.jsonl");
  copyFileSync(source.getSessionFile()!, file);
  const original = readFileSync(file, "utf8");
  const forkAt = async (
    id: number,
    anchor: Parameters<typeof piMessageForkCheckpoint>[0],
  ) => {
    const threadId = `thr_branch_${id}`;
    const fork = await harness.request(id, "thread/fork", {
      threadId,
      cwd: harness.workspaceDir,
      sourceProviderThreadId: "thr_history",
      sourceProviderCheckpointId: piMessageForkCheckpoint(anchor),
      options: FULL_PERMISSION_OPTIONS,
      instructionMode: "append",
    });
    expect(fork.result).toMatchObject({ providerThreadId: threadId });
    const target = join(sessionDir, threadId + ".jsonl");
    return existsSync(target)
      ? SessionManager.open(target, sessionDir, harness.workspaceDir)
          .getBranch()
          .map((entry) => entry.id)
      : [];
  };
  const turn = { startCheckpointId: first, endCheckpointId: last, count: 2 };
  const reply = {
    role: "assistant" as const,
    position: "at" as const,
    text: "same",
  };
  const user = { role: "user" as const };
  const early = await forkAt(1, { ...turn, index: 0, message: reply });
  expect(early.at(-1)).toBe(intermediate);
  expect(early).not.toContain(toolOnly);
  expect((await forkAt(2, { ...turn, index: 1, message: reply })).at(-1)).toBe(
    last,
  );
  expect((await forkAt(3, { ...turn, index: 0, message: user })).at(-1)).toBe(
    first,
  );
  expect((await forkAt(4, { ...turn, index: 1, message: user })).at(-1)).toBe(
    result,
  );
  expect(
    await forkAt(5, {
      startCheckpointId: null,
      endCheckpointId: first,
      index: 0,
      count: 1,
      message: user,
    }),
  ).toEqual([]);
  expect(
    await forkAt(6, {
      ...turn,
      endCheckpointId: null,
      index: 0,
      count: 1,
      message: reply,
    }),
  ).toEqual(early);
  expect(readFileSync(file, "utf8")).toBe(original);
}, 60_000);

it.each([73, 31])(
  "excludes a full reasoning answer after %i tool results without changing the input prefix",
  async (tools) => {
    const source = SessionManager.create(harness.workspaceDir, sessionDir);
    source.appendMessage({
      role: "user",
      content: "Investigate",
      timestamp: 1,
    });
    for (let i = 0; i < tools; i++) {
      source.appendMessage({
        ...assistant("", 2 * i + 2),
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "plan " + i },
          { type: "toolCall", id: "call-" + i, name: "read", arguments: {} },
        ],
      });
      source.appendMessage({
        role: "toolResult",
        toolCallId: "call-" + i,
        toolName: "read",
        content: [{ type: "text", text: "result " + i }],
        isError: false,
        timestamp: 2 * i + 3,
      });
    }
    const toolLeaf = source.getLeafId();
    const prefix = source.buildSessionContext().messages;
    const endCheckpointId = source.appendMessage({
      ...assistant("broken", 2 * tools + 4),
      content: [
        { type: "thinking", thinking: "unwanted".repeat(3000) },
        { type: "text", text: "broken" },
      ],
    });
    const original = join(sessionDir, "thr_with_tools.jsonl");
    copyFileSync(source.getSessionFile()!, original);
    const before = readFileSync(original);
    const fork = await harness.request(1, "thread/fork", {
      threadId: "thr_before",
      cwd: harness.workspaceDir,
      sourceProviderThreadId: "thr_with_tools",
      sourceProviderCheckpointId: piMessageForkCheckpoint({
        startCheckpointId: null,
        endCheckpointId,
        index: 0,
        count: 1,
        message: { role: "assistant", position: "before", text: "broken" },
      }),
      options: FULL_PERMISSION_OPTIONS,
      instructionMode: "append",
    });
    expect(fork.result).toMatchObject({ providerThreadId: "thr_before" });
    const target = SessionManager.open(
      join(sessionDir, "thr_before.jsonl"),
      sessionDir,
      harness.workspaceDir,
    );
    expect(target.getLeafId()).toBe(toolLeaf);
    expect(target.buildSessionContext().messages).toEqual(prefix);
    expect(target.getEntry(endCheckpointId)).toBeUndefined();
    expect(readFileSync(original)).toEqual(before);
  },
  30_000,
);

it("rejects a stale message position without falling back to the tip", async () => {
  const source = SessionManager.create(harness.workspaceDir, sessionDir);
  source.appendMessage({ role: "user", content: "first", timestamp: 1 });
  const endCheckpointId = source.appendMessage(
    assistant("different answer", 2),
  );
  copyFileSync(source.getSessionFile()!, join(sessionDir, "thr_stale.jsonl"));
  const checkpoint = piMessageForkCheckpoint({
    startCheckpointId: null,
    endCheckpointId,
    index: 0,
    count: 1,
    message: { role: "assistant", position: "at", text: "original answer" },
  });
  expect(checkpoint).not.toContain("original answer");
  const fork = await harness.request(1, "thread/fork", {
    threadId: "thr_invalid",
    cwd: harness.workspaceDir,
    sourceProviderThreadId: "thr_stale",
    sourceProviderCheckpointId: checkpoint,
    options: FULL_PERMISSION_OPTIONS,
    instructionMode: "append",
  });
  expect(fork.error).toMatchObject({
    message: expect.stringContaining("does not match"),
  });
  expect(existsSync(join(sessionDir, "thr_invalid.jsonl"))).toBe(false);
}, 30_000);

it("refuses a fork whose source session is missing", async () => {
  const fork = await harness.request(1, "thread/fork", {
    threadId: "thr_ckpt_missing",
    cwd: harness.workspaceDir,
    sourceProviderThreadId: "thr_never_existed",
    options: FULL_PERMISSION_OPTIONS,
    instructionMode: "append",
  });
  expect(fork.error).toMatchObject({
    message: expect.stringContaining("source pi session file not found"),
  });
}, 30_000);
