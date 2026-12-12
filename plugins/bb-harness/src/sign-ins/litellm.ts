import type {
  Api,
  ApiKeyAuth,
  Model,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Provider } from "@earendil-works/pi-ai/models";
import { z } from "zod";

export const LITELLM_PROVIDER = "litellm";
export const LITELLM_NAME = "LiteLLM (hongllm)";
export const LITELLM_URL_ENV = "BB_HARNESS_LITELLM_URL";
export const LITELLM_DEFAULT_URL = "https://llm.hktlabs.com/v1";
export const LITELLM_STALE_MS = 10 * 60_000;

const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_CONTEXT_WINDOW = 131_072;
const MAX_OUTPUT_TOKENS = 65_536;

const NO_TOP_LEVELS: ThinkingLevelMap = { xhigh: null, max: null };

const THINKING_LEVELS: readonly [RegExp, ThinkingLevelMap][] = [
  [
    /^qwen4-/u,
    {
      off: "none",
      minimal: "low",
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
  ],
  [/thinkingcap/u, { off: "none", high: "xhigh", xhigh: null, max: null }],
  [/flash-next/u, { high: "xhigh", xhigh: null, max: null }],
];

export interface LiteLLMModelFacts {
  id: string;
  contextWindow?: number | undefined;
  maxTokens?: number | undefined;
  vision?: boolean | undefined;
  reasoning?: boolean | undefined;
}

export const LITELLM_KNOWN_MODELS: readonly LiteLLMModelFacts[] = [
  { id: "qwen3.8-27b", contextWindow: 262_144 },
  { id: "qwen3.8-flash-next-spark", contextWindow: 262_144 },
  {
    id: "qwen3.8-flash-next-thinkingcap-spark",
    contextWindow: 262_144,
    vision: true,
  },
  { id: "qwen4-35b-a3b-mac-studio", contextWindow: 1_048_576, vision: true },
];

const limit = z.number().int().positive().nullish().catch(undefined);

const modelsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      max_input_tokens: limit,
      max_output_tokens: limit,
    }),
  ),
});

const modelInfoSchema = z.object({
  data: z.array(
    z.object({
      model_name: z.string(),
      model_info: z
        .object({
          mode: z.string().nullish().catch(undefined),
          supports_vision: z.boolean().nullish().catch(undefined),
          supports_reasoning: z.boolean().nullish().catch(undefined),
          max_input_tokens: limit,
          max_output_tokens: limit,
        })
        .nullish()
        .catch(undefined),
    }),
  ),
});

export function isGatewayUrl(value: string): boolean {
  if (value.trim() === "") {
    return true;
  }
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export const litellmSettings = {
  litellmUrl: {
    type: "string" as const,
    label: `${LITELLM_NAME} gateway URL`,
    description: `The OpenAI-compatible base URL the ${LITELLM_NAME} sign-in talks to, ending where /models and /chat/completions begin (for example ${LITELLM_DEFAULT_URL}). Empty uses ${LITELLM_URL_ENV} on the server, or ${LITELLM_DEFAULT_URL} without it. A change applies at once, to the model list and to the next request of every thread; a kept key stays and is sent to the new address.`,
    experimental_schema: z.string().refine(isGatewayUrl, {
      message: "Enter an http:// or https:// URL, or leave it empty.",
    }),
    default: "",
  },
};

export function litellmBaseUrl(configured: string | undefined): string {
  const url =
    configured === undefined || configured.trim() === ""
      ? LITELLM_DEFAULT_URL
      : configured.trim();
  return url.replace(/\/+$/u, "");
}

function thinkingLevelsOf(id: string): ThinkingLevelMap {
  return (
    THINKING_LEVELS.find(([pattern]) => pattern.test(id))?.[1] ?? NO_TOP_LEVELS
  );
}

export function litellmModel(
  baseUrl: string,
  facts: LiteLLMModelFacts,
): Model<"openai-completions"> {
  const contextWindow = facts.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  return {
    id: facts.id,
    name: facts.id,
    api: "openai-completions",
    provider: LITELLM_PROVIDER,
    baseUrl,
    reasoning: facts.reasoning ?? true,
    thinkingLevelMap: thinkingLevelsOf(facts.id),
    input: facts.vision === true ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: Math.min(
      facts.maxTokens ?? MAX_OUTPUT_TOKENS,
      MAX_OUTPUT_TOKENS,
      contextWindow,
    ),
    compat: {
      supportsStore: false,
      supportsReasoningEffort: true,
      supportsLongCacheRetention: false,
    },
  };
}

export type LiteLLMCheck =
  | { kind: "listed"; models: LiteLLMModelFacts[] }
  | { kind: "refused"; status: number }
  | { kind: "unreachable"; reason: string };

async function getJson(
  url: string,
  key: string,
  signal: AbortSignal | undefined,
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: { accept: "application/json", authorization: `Bearer ${key}` },
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  });
  return {
    status: response.status,
    body: response.ok ? await response.json() : null,
  };
}

async function modelInfoOf(
  baseUrl: string,
  key: string,
  signal: AbortSignal | undefined,
): Promise<Map<string, z.infer<typeof modelInfoSchema>["data"][number]>> {
  const found = new Map<
    string,
    z.infer<typeof modelInfoSchema>["data"][number]
  >();
  const answer = await getJson(`${baseUrl}/model/info`, key, signal).catch(
    () => undefined,
  );
  const parsed = modelInfoSchema.safeParse(answer?.body);
  if (parsed.success) {
    for (const entry of parsed.data.data) {
      found.set(entry.model_name, entry);
    }
  }
  return found;
}

export async function listLiteLLMModels(
  baseUrl: string,
  key: string,
  signal?: AbortSignal,
): Promise<LiteLLMCheck> {
  let answer: { status: number; body: unknown };
  try {
    answer = await getJson(`${baseUrl}/models`, key, signal);
  } catch (error) {
    return {
      kind: "unreachable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (answer.status === 401 || answer.status === 403) {
    return { kind: "refused", status: answer.status };
  }
  const parsed = modelsSchema.safeParse(answer.body);
  if (answer.status !== 200 || !parsed.success) {
    return {
      kind: "unreachable",
      reason: `GET ${baseUrl}/models answered ${answer.status}${parsed.success ? "" : " without a model list"}`,
    };
  }
  const info = await modelInfoOf(baseUrl, key, signal);
  const models: LiteLLMModelFacts[] = [];
  for (const entry of parsed.data.data) {
    const details = info.get(entry.id)?.model_info ?? undefined;
    if (
      details?.mode !== undefined &&
      details.mode !== null &&
      details.mode !== "chat"
    ) {
      continue;
    }
    models.push({
      id: entry.id,
      contextWindow:
        entry.max_input_tokens ?? details?.max_input_tokens ?? undefined,
      maxTokens:
        entry.max_output_tokens ?? details?.max_output_tokens ?? undefined,
      vision: details?.supports_vision ?? undefined,
      reasoning: details?.supports_reasoning ?? undefined,
    });
  }
  return { kind: "listed", models };
}

export function refusedKeyMessage(baseUrl: string, status: number): string {
  return `${LITELLM_NAME} at ${baseUrl} refused that key (${status}). Check the key and enter it again.`;
}

export interface LiteLLMProviderArgs {
  baseUrl?: string | undefined;
  key: () => Promise<string | undefined>;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

export interface LiteLLM {
  readonly provider: Provider;
  readonly baseUrl: string;
  setBaseUrl(configured: string | undefined): void;
  refresh(signal?: AbortSignal): Promise<void>;
  verifyKey(key: string, signal?: AbortSignal): Promise<string | null>;
  onModelsChange(listener: () => void): void;
}

export function createLiteLLM(args: LiteLLMProviderArgs): LiteLLM {
  let baseUrl = litellmBaseUrl(args.baseUrl);
  const now = args.now ?? Date.now;
  const knownAt = (url: string): Model<"openai-completions">[] =>
    LITELLM_KNOWN_MODELS.map((facts) => litellmModel(url, facts));
  let known = knownAt(baseUrl);
  let listed: Model<"openai-completions">[] | undefined;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const streams = openAICompletionsApi();

  function changed(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  async function fetchOnce(signal?: AbortSignal): Promise<void> {
    checkedAt = now();
    const asked = baseUrl;
    const key = await args.key();
    if (key === undefined || key === "") {
      return;
    }
    const answer = await listLiteLLMModels(asked, key, signal);
    if (asked !== baseUrl) {
      return;
    }
    if (answer.kind !== "listed") {
      args.log?.(
        `${LITELLM_NAME}: could not list models`,
        answer.kind === "refused"
          ? `refused (${answer.status})`
          : answer.reason,
      );
      return;
    }
    listed = answer.models.map((facts) => litellmModel(asked, facts));
    changed();
  }

  function refresh(signal?: AbortSignal): Promise<void> {
    if (running !== undefined) {
      return running;
    }
    const started: Promise<void> = fetchOnce(signal)
      .catch((error: unknown) => {
        args.log?.(`${LITELLM_NAME}: could not list models`, error);
      })
      .finally(() => {
        if (running === started) {
          running = undefined;
        }
      });
    running = started;
    return started;
  }

  function setBaseUrl(configured: string | undefined): void {
    const next = litellmBaseUrl(configured);
    if (next === baseUrl) {
      return;
    }
    baseUrl = next;
    known = knownAt(next);
    listed = undefined;
    checkedAt = Number.NEGATIVE_INFINITY;
    running = undefined;
    changed();
    void refresh();
  }

  const atCurrentUrl = <M extends Model<Api>>(model: M): M =>
    model.baseUrl === baseUrl ? model : { ...model, baseUrl };

  const keyAuth: ApiKeyAuth = {
    name: `${LITELLM_NAME} API key`,
    login: async (interaction) => {
      const key = (
        await interaction.prompt({
          type: "secret",
          message: `Enter the ${LITELLM_NAME} API key for ${baseUrl}`,
        })
      ).trim();
      const answer = await listLiteLLMModels(baseUrl, key, interaction.signal);
      if (answer.kind === "refused") {
        throw new Error(refusedKeyMessage(baseUrl, answer.status));
      }
      return { type: "api_key", key };
    },
    resolve: async ({ credential }) =>
      credential?.key === undefined || credential.key === ""
        ? undefined
        : { auth: { apiKey: credential.key }, source: "stored credential" },
  };

  const provider: Provider = {
    id: LITELLM_PROVIDER,
    name: LITELLM_NAME,
    get baseUrl() {
      return baseUrl;
    },
    auth: { apiKey: keyAuth },
    getModels: () => {
      if (running === undefined && now() - checkedAt >= LITELLM_STALE_MS) {
        void refresh();
      }
      return listed ?? known;
    },
    stream: ((model, context, options) =>
      streams.stream(
        atCurrentUrl(model),
        context,
        options,
      )) as Provider["stream"],
    streamSimple: (model, context, options) =>
      streams.streamSimple(atCurrentUrl(model), context, options),
  };

  return {
    provider,
    get baseUrl() {
      return baseUrl;
    },
    setBaseUrl,
    refresh,
    async verifyKey(key, signal) {
      const answer = await listLiteLLMModels(baseUrl, key, signal);
      return answer.kind === "refused"
        ? refusedKeyMessage(baseUrl, answer.status)
        : null;
    },
    onModelsChange(listener) {
      listeners.add(listener);
    },
  };
}
