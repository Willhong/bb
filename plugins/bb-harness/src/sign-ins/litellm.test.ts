import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cacheLifetimeOf } from "../cache-lifetimes.js";
import { createEchoModels } from "../echo-model.js";
import { createAgentModels } from "../models.js";
import {
  LITELLM_DEFAULT_URL,
  LITELLM_KNOWN_MODELS,
  LITELLM_PROVIDER,
  LITELLM_STALE_MS,
  createLiteLLM,
  litellmBaseUrl,
  litellmSettings,
} from "./litellm.js";
import { createSignIns } from "./service.js";

const KEY = "sk-litellm-test";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Seen {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

interface Gateway {
  url: string;
  seen: Seen[];
  models: Record<string, unknown>[];
  info: Record<string, unknown>[];
  listDelayMs: number;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function answerChat(response: ServerResponse, model: string): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: unknown): void => {
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  send(chunk({ role: "assistant", content: "from " }, null));
  send(chunk({ content: "hongllm" }, null));
  send(chunk({}, "stop"));
  send({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
  response.write("data: [DONE]\n\n");
  response.end();
}

async function fakeGateway(): Promise<Gateway> {
  const gateway: Gateway = {
    url: "",
    seen: [],
    listDelayMs: 0,
    models: [
      {
        id: "qwen4-35b-a3b-mac-studio",
        object: "model",
        max_input_tokens: 1_048_576,
        max_output_tokens: 393_216,
      },
      { id: "qwen3.8-27b", object: "model" },
      { id: "text-embedding", object: "model" },
    ],
    info: [
      {
        model_name: "qwen4-35b-a3b-mac-studio",
        model_info: { supports_vision: true, supports_reasoning: true },
      },
      {
        model_name: "qwen3.8-27b",
        model_info: { max_input_tokens: 262_144, supports_vision: false },
      },
      { model_name: "text-embedding", model_info: { mode: "embedding" } },
    ],
  };
  const server = http.createServer((request, response) => {
    void readBody(request).then((raw) => {
      const path = new URL(request.url ?? "/", "http://gateway").pathname;
      gateway.seen.push({
        path,
        authorization: request.headers.authorization,
        body: raw === "" ? null : (JSON.parse(raw) as Record<string, unknown>),
      });
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      response.setHeader("content-type", "application/json");
      if (path === "/v1/models") {
        const list = JSON.stringify({ object: "list", data: gateway.models });
        setTimeout(() => response.end(list), gateway.listDelayMs);
      } else if (path === "/v1/model/info") {
        response.end(JSON.stringify({ data: gateway.info }));
      } else if (path === "/v1/chat/completions") {
        answerChat(response, String(JSON.parse(raw).model));
      } else {
        response.writeHead(404);
        response.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  gateway.url = `http://127.0.0.1:${port}/v1`;
  return gateway;
}

function signInsAt(url: string) {
  const directory = mkdtempSync(join(tmpdir(), "bb-harness-litellm-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const signIns = createSignIns({
    directory,
    agentName: "bb harness",
    log: () => {},
    litellmUrl: url,
  });
  cleanups.push(() => signIns.dispose());
  const provider = signIns
    .providers()
    .find((candidate) => candidate.id === LITELLM_PROVIDER);
  if (provider === undefined) throw new Error("No LiteLLM provider.");
  return { signIns, provider };
}

async function until(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !check(); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(check()).toBe(true);
}

describe("the LiteLLM (hongllm) provider", () => {
  it("defaults to the hongllm gateway and drops a trailing slash", () => {
    expect(litellmBaseUrl(undefined)).toBe(LITELLM_DEFAULT_URL);
    expect(litellmBaseUrl("  ")).toBe(LITELLM_DEFAULT_URL);
    expect(litellmBaseUrl("http://gateway:4000/v1/")).toBe(
      "http://gateway:4000/v1",
    );
  });

  it("is offered with a key sign-in among the featured rows", async () => {
    const { signIns } = signInsAt("http://127.0.0.1:9/v1");
    const row = (await signIns.listed()).find(
      (provider) => provider.id === LITELLM_PROVIDER,
    );
    expect(row).toMatchObject({
      name: "LiteLLM (hongllm)",
      featured: true,
      methods: [{ kind: "key", subscription: false }],
      signIn: null,
    });
  });

  it("offers the known models before the gateway has listed any", () => {
    const { provider } = signInsAt("http://127.0.0.1:9/v1");
    expect(provider.getModels().map((model) => model.id)).toEqual(
      LITELLM_KNOWN_MODELS.map((facts) => facts.id),
    );
    expect(
      provider.getModels().every((model) => model.api === "openai-completions"),
    ).toBe(true);
  });

  it("lists the gateway's chat models once a key is set, with their limits", async () => {
    const gateway = await fakeGateway();
    const { signIns, provider } = signInsAt(gateway.url);
    let changed = 0;
    signIns.onModelsChange(() => {
      changed += 1;
    });
    await signIns.flows.setKey(LITELLM_PROVIDER, ` ${KEY} `);
    await until(() => changed > 0);
    const models = provider.getModels();
    expect(models.map((model) => model.id)).toEqual([
      "qwen4-35b-a3b-mac-studio",
      "qwen3.8-27b",
    ]);
    const [qwen4, qwen38] = models as Model<Api>[];
    expect(qwen4).toMatchObject({
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      input: ["text", "image"],
      reasoning: true,
      baseUrl: gateway.url,
    });
    expect(qwen38).toMatchObject({
      contextWindow: 262_144,
      input: ["text"],
    });
    expect(
      gateway.seen
        .filter((request) => request.path === "/v1/models")
        .every((request) => request.authorization === `Bearer ${KEY}`),
    ).toBe(true);
  });

  it("updates idle pickers when gateway models change and stops on disposal", async () => {
    const gateway = await fakeGateway();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { signIns, provider } = signInsAt(gateway.url);
      let changes = 0;
      signIns.onModelsChange(() => {
        changes += 1;
      });
      await signIns.flows.setKey(LITELLM_PROVIDER, KEY);
      await until(() => changes === 1);
      gateway.models = [{ id: "new-chat", object: "model" }];
      await vi.advanceTimersByTimeAsync(60_000);
      await until(() => changes === 2);
      expect(provider.getModels().map((model) => model.id)).toEqual([
        "new-chat",
      ]);
      signIns.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not notify pickers again for identical models", async () => {
    const gateway = await fakeGateway();
    const litellm = createLiteLLM({
      baseUrl: gateway.url,
      key: async () => KEY,
    });
    const changed = vi.fn();
    litellm.onModelsChange(changed);
    await litellm.refresh();
    await litellm.refresh();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("turns away a key the gateway refuses and keeps nothing", async () => {
    const gateway = await fakeGateway();
    const { signIns } = signInsAt(gateway.url);
    await expect(
      signIns.flows.setKey(LITELLM_PROVIDER, "sk-wrong"),
    ).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringContaining("refused that key (401)"),
    });
    expect(signIns.store.accounts(LITELLM_PROVIDER)).toEqual([]);
  });

  it("keeps a key while the gateway cannot be reached, offering the known models", async () => {
    const { signIns, provider } = signInsAt("http://127.0.0.1:9/v1");
    await signIns.flows.setKey(LITELLM_PROVIDER, KEY);
    expect(signIns.store.accounts(LITELLM_PROVIDER)).toHaveLength(1);
    expect(provider.getModels().map((model) => model.id)).toEqual(
      LITELLM_KNOWN_MODELS.map((facts) => facts.id),
    );
  });

  it("keeps its last list when a later listing fails", async () => {
    const gateway = await fakeGateway();
    let now = 0;
    let key = KEY;
    const litellm = createLiteLLM({
      baseUrl: gateway.url,
      key: async () => key,
      now: () => now,
    });
    await litellm.refresh();
    expect(litellm.provider.getModels()).toHaveLength(2);
    key = "sk-revoked";
    now += LITELLM_STALE_MS;
    await litellm.refresh();
    expect(litellm.provider.getModels()).toHaveLength(2);
  });

  it("joins a listing under way, and asks the gateway again only after the list has gone stale", async () => {
    const gateway = await fakeGateway();
    let now = 0;
    const litellm = createLiteLLM({
      baseUrl: gateway.url,
      key: async () => KEY,
      now: () => now,
    });
    const listings = () =>
      gateway.seen.filter((request) => request.path === "/v1/models").length;
    litellm.provider.getModels();
    await litellm.refresh();
    expect(listings()).toBe(1);
    await litellm.refresh();
    expect(listings()).toBe(2);
    now += LITELLM_STALE_MS - 1;
    litellm.provider.getModels();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(listings()).toBe(2);
    now += 1;
    litellm.provider.getModels();
    await until(() => listings() === 3);
  });

  it("streams a reply through chat completions with the kept key", async () => {
    const gateway = await fakeGateway();
    const { signIns, provider } = signInsAt(gateway.url);
    await signIns.flows.setKey(LITELLM_PROVIDER, KEY);
    const agentModels = createAgentModels({
      echo: createEchoModels().models,
      offerEcho: () => false,
      providers: signIns.providers,
      store: signIns.store,
    });
    await until(() => provider.getModels().length === 2);
    expect(agentModels.list().map((model) => model.id)).toContain(
      "litellm/qwen3.8-27b",
    );
    const model = provider
      .getModels()
      .find((candidate) => candidate.id === "qwen3.8-27b") as Model<Api>;
    expect(cacheLifetimeOf(model)).toBeUndefined();
    const reply = await agentModels.models
      .streamSimple(
        model,
        { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
        { reasoning: "high", sessionId: "thread-1" },
      )
      .result();
    expect(reply.stopReason).toBe("stop");
    expect(reply.content).toEqual([{ type: "text", text: "from hongllm" }]);
    const chat = gateway.seen.find(
      (request) => request.path === "/v1/chat/completions",
    );
    expect(chat?.authorization).toBe(`Bearer ${KEY}`);
    expect(chat?.body).toMatchObject({
      model: "qwen3.8-27b",
      stream: true,
      reasoning_effort: "high",
    });
    expect(chat?.body).not.toHaveProperty("store");
    expect(chat?.body).not.toHaveProperty("prompt_cache_retention");
  });

  it("accepts an http(s) gateway URL or nothing in the setting", () => {
    const schema = litellmSettings.litellmUrl.experimental_schema;
    expect(schema.safeParse("").success).toBe(true);
    expect(schema.safeParse("https://gateway.example/v1").success).toBe(true);
    expect(schema.safeParse("http://10.0.0.2:4000/v1/").success).toBe(true);
    expect(schema.safeParse("gateway.example/v1").success).toBe(false);
    expect(schema.safeParse("ftp://gateway.example/v1").success).toBe(false);
  });

  it("moves to another gateway: drops the old list, lists the new one, and streams there", async () => {
    const first = await fakeGateway();
    const second = await fakeGateway();
    second.models = [{ id: "qwen3.8-27b", object: "model" }];
    const { signIns, provider } = signInsAt(first.url);
    await signIns.flows.setKey(LITELLM_PROVIDER, KEY);
    await until(() => provider.getModels().length === 2);
    const agentModels = createAgentModels({
      echo: createEchoModels().models,
      offerEcho: () => false,
      providers: signIns.providers,
      store: signIns.store,
    });
    const before = provider
      .getModels()
      .find((model) => model.id === "qwen3.8-27b") as Model<Api>;
    let changed = 0;
    signIns.onModelsChange(() => {
      changed += 1;
    });
    signIns.setLiteLLMUrl(`${second.url}/`);
    expect(provider.baseUrl).toBe(second.url);
    expect(changed).toBe(1);
    expect(provider.getModels().map((model) => model.id)).toEqual(
      LITELLM_KNOWN_MODELS.map((facts) => facts.id),
    );
    await until(() => provider.getModels().length === 1);
    expect(provider.getModels()[0]).toMatchObject({
      id: "qwen3.8-27b",
      baseUrl: second.url,
    });
    const reply = await agentModels.models
      .streamSimple(
        before,
        { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
        { sessionId: "thread-1" },
      )
      .result();
    expect(reply.content).toEqual([{ type: "text", text: "from hongllm" }]);
    expect(
      second.seen.some((request) => request.path === "/v1/chat/completions"),
    ).toBe(true);
    expect(
      first.seen.some((request) => request.path === "/v1/chat/completions"),
    ).toBe(false);
  });

  it("drops a listing from the old gateway that answers after the change", async () => {
    const first = await fakeGateway();
    first.listDelayMs = 100;
    const second = await fakeGateway();
    second.models = [{ id: "qwen3.8-27b", object: "model" }];
    const litellm = createLiteLLM({ baseUrl: first.url, key: async () => KEY });
    const old = litellm.refresh();
    litellm.setBaseUrl(second.url);
    await until(() => litellm.provider.getModels().length === 1);
    await old;
    expect(litellm.provider.getModels().map((model) => model.baseUrl)).toEqual([
      second.url,
    ]);
  });

  it("goes back to the server's gateway when the setting is emptied", async () => {
    const first = await fakeGateway();
    const second = await fakeGateway();
    const { signIns, provider } = signInsAt(first.url);
    signIns.setLiteLLMUrl(second.url);
    expect(provider.baseUrl).toBe(second.url);
    signIns.setLiteLLMUrl("  ");
    expect(provider.baseUrl).toBe(first.url);
    signIns.setLiteLLMUrl(undefined);
    expect(provider.baseUrl).toBe(first.url);
  });
});
