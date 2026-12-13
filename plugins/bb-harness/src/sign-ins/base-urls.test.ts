import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { afterEach, describe, expect, it } from "vitest";
import { createEchoModels } from "../echo-model.js";
import { createAgentModels } from "../models.js";
import {
  baseUrlSettings,
  configuredUrl,
  withCustomBaseUrl,
} from "./base-urls.js";
import { createSignIns } from "./service.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function recordingProvider(id: string, officialUrl: string) {
  const seen: string[] = [];
  const headers: Array<Record<string, string | null> | undefined> = [];
  const model = {
    id: "some-model",
    provider: id,
    baseUrl: officialUrl,
  } as unknown as Model<Api>;
  const base = {
    id,
    name: id,
    auth: {},
    getModels: () => [model],
    stream: (requested: Model<Api>) => {
      seen.push(requested.baseUrl);
      return undefined;
    },
    streamSimple: (
      requested: Model<Api>,
      _context: unknown,
      options?: { headers?: Record<string, string | null> },
    ) => {
      seen.push(requested.baseUrl);
      headers.push(options?.headers);
      return undefined;
    },
  } as unknown as Provider;
  return { base, model, seen, headers };
}

const CONTEXT = { messages: [] } as unknown as Parameters<
  Provider["streamSimple"]
>[1];

describe("custom Anthropic and OpenAI URLs", () => {
  it("leaves every other provider as it is", () => {
    const { base } = recordingProvider("google", "https://google.example");
    expect(withCustomBaseUrl(base, () => "http://gateway")).toBe(base);
  });

  it("sends Anthropic API key requests to the custom URL and Claude subscription requests to Anthropic", () => {
    const { base, model, seen } = recordingProvider(
      "anthropic",
      "https://api.anthropic.com",
    );
    let url: string | undefined;
    const routed = withCustomBaseUrl(base, () => url);
    routed.streamSimple(model, CONTEXT, { apiKey: "sk-ant-api03-key" });
    url = "http://gateway/anthropic";
    routed.streamSimple(model, CONTEXT, { apiKey: "sk-ant-api03-key" });
    routed.stream(model, CONTEXT, { apiKey: "proxy-key" });
    routed.streamSimple(model, CONTEXT, {});
    routed.streamSimple(model, CONTEXT, { apiKey: "sk-ant-oat01-token" });
    expect(seen).toEqual([
      "https://api.anthropic.com",
      "http://gateway/anthropic",
      "http://gateway/anthropic",
      "http://gateway/anthropic",
      "https://api.anthropic.com",
    ]);
  });

  it("names the conversation to an Anthropic gateway only, keeping a header the caller set", () => {
    const { base, model, headers } = recordingProvider(
      "anthropic",
      "https://api.anthropic.com",
    );
    const routed = withCustomBaseUrl(base, () => "http://gateway");
    routed.streamSimple(model, CONTEXT, { apiKey: "k", sessionId: "s-1" });
    routed.streamSimple(model, CONTEXT, {
      apiKey: "k",
      sessionId: "s-2",
      headers: { "X-Claude-Code-Session-Id": "mine", other: "1" },
    });
    routed.streamSimple(model, CONTEXT, {
      apiKey: "sk-ant-oat01-token",
      sessionId: "s-3",
    });
    routed.streamSimple(model, CONTEXT, { apiKey: "k" });
    expect(headers).toEqual([
      { "X-Claude-Code-Session-Id": "s-1" },
      { "X-Claude-Code-Session-Id": "mine", other: "1" },
      undefined,
      undefined,
    ]);
  });

  it("sends OpenAI API key requests to the custom URL and ChatGPT sign-in requests to OpenAI", () => {
    const { base, model, seen } = recordingProvider(
      "openai",
      "https://api.openai.com/v1",
    );
    const routed = withCustomBaseUrl(base, () => "http://gateway/v1");
    routed.streamSimple(model, CONTEXT, { apiKey: "sk-proj-key" });
    routed.streamSimple(model, CONTEXT, { apiKey: "litellm-key" });
    routed.streamSimple(model, CONTEXT, {
      apiKey: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJl",
    });
    expect(seen).toEqual([
      "http://gateway/v1",
      "http://gateway/v1",
      "https://api.openai.com/v1",
    ]);
  });

  it("treats an empty setting as no custom URL and drops a trailing slash", () => {
    expect(configuredUrl(undefined)).toBeUndefined();
    expect(configuredUrl("  ")).toBeUndefined();
    expect(configuredUrl(" http://gateway/v1/ ")).toBe("http://gateway/v1");
  });

  it("accepts an http(s) URL or nothing in the settings", () => {
    for (const setting of Object.values(baseUrlSettings)) {
      const schema = setting.experimental_schema;
      expect(schema.safeParse("").success).toBe(true);
      expect(schema.safeParse("https://gateway.example/v1").success).toBe(true);
      expect(schema.safeParse("gateway.example").success).toBe(false);
    }
  });
});

interface Seen {
  path: string;
  headers: http.IncomingHttpHeaders;
}

async function fakeGateway(): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push({
        path: new URL(request.url ?? "/", "http://gateway").pathname,
        headers: request.headers,
      });
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "fake gateway" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

function signedIn() {
  const directory = mkdtempSync(join(tmpdir(), "bb-harness-base-urls-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const signIns = createSignIns({
    directory,
    agentName: "bb harness",
    log: () => {},
  });
  cleanups.push(() => signIns.dispose());
  const agentModels = createAgentModels({
    echo: createEchoModels().models,
    offerEcho: () => false,
    providers: signIns.providers,
    store: signIns.store,
  });
  const ask = async (
    providerId: string,
    modelId: string,
    cacheRetention?: "none",
  ): Promise<void> => {
    const provider = signIns
      .providers()
      .find((candidate) => candidate.id === providerId);
    const model = provider
      ?.getModels()
      .find((candidate) => candidate.id === modelId);
    if (model === undefined) throw new Error(`No ${providerId}/${modelId}.`);
    const context = {
      messages: [
        { role: "user" as const, content: "hi", timestamp: Date.now() },
      ],
    };
    const options = { sessionId: "thread-1", maxRetries: 0 };
    if (cacheRetention === "none") {
      await agentModels.models.completeSimple(model, context, {
        ...options,
        cacheRetention,
      });
    } else {
      await agentModels.models.streamSimple(model, context, options).result();
    }
  };
  return { signIns, ask };
}

describe("requests through the real providers", () => {
  it("send an Anthropic API key request to the gateway, and follow a changed URL", async () => {
    const gateway = await fakeGateway();
    const next = await fakeGateway();
    const { signIns, ask } = signedIn();
    await signIns.flows.setKey("anthropic", "sk-ant-api03-test");
    const modelId = signIns
      .providers()
      .find((provider) => provider.id === "anthropic")
      ?.getModels()[0]?.id;
    if (modelId === undefined) throw new Error("No Anthropic model.");
    signIns.setBaseUrl("anthropic", `${gateway.url}/`);
    await ask("anthropic", modelId);
    expect(gateway.seen).toHaveLength(1);
    expect(gateway.seen[0]).toMatchObject({
      path: "/v1/messages",
      headers: {
        "x-api-key": "sk-ant-api03-test",
        "x-claude-code-session-id": "thread-1",
      },
    });
    signIns.setBaseUrl("anthropic", next.url);
    await ask("anthropic", modelId);
    expect(gateway.seen).toHaveLength(1);
    expect(next.seen).toHaveLength(1);
  });

  it("sends the same OpenAI gateway session ID for replies and uncached summaries", async () => {
    const gateway = await fakeGateway();
    const { signIns, ask } = signedIn();
    await signIns.flows.setKey("openai", "sk-proj-test");
    const modelId = signIns
      .providers()
      .find((provider) => provider.id === "openai")
      ?.getModels()[0]?.id;
    if (modelId === undefined) throw new Error("No OpenAI model.");
    signIns.setBaseUrl("openai", `${gateway.url}/v1`);
    await ask("openai", modelId);
    await ask("openai", modelId, "none");
    expect(gateway.seen).toHaveLength(2);
    for (const request of gateway.seen) {
      expect(request).toMatchObject({
        path: "/v1/responses",
        headers: {
          authorization: "Bearer sk-proj-test",
          "session-id": "thread-1",
        },
      });
    }
  });
});
