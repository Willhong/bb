import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { z } from "zod";

interface BaseUrlRule {
  name: string;
  officialUrl: string;
  example: string;
  subscription: (apiKey: string) => boolean;
}

const CHATGPT_ACCESS_TOKEN = /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/u;

const ANTHROPIC: BaseUrlRule = {
  name: "Anthropic",
  officialUrl: "https://api.anthropic.com",
  example: "https://gateway.example/anthropic",
  subscription: (apiKey) => apiKey.includes("sk-ant-oat"),
};

const OPENAI: BaseUrlRule = {
  name: "OpenAI",
  officialUrl: "https://api.openai.com/v1",
  example: "https://gateway.example/v1",
  subscription: (apiKey) => CHATGPT_ACCESS_TOKEN.test(apiKey),
};

const BASE_URL_RULES = new Map<string, BaseUrlRule>([
  ["anthropic", ANTHROPIC],
  ["openai", OPENAI],
]);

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

export const gatewayUrlSchema = z.string().refine(isGatewayUrl, {
  message: "Enter an http:// or https:// URL, or leave it empty.",
});

export function configuredUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? undefined : trimmed.replace(/\/+$/u, "");
}

function urlSetting(rule: BaseUrlRule) {
  return {
    type: "string" as const,
    label: `${rule.name} API URL`,
    description: `Where requests made with an ${rule.name} API key go, instead of ${rule.officialUrl}; for a proxy or gateway that speaks the ${rule.name} API (for example ${rule.example}). Empty uses ${rule.officialUrl}. A subscription sign-in keeps going to ${rule.name} itself. A change applies from the next request of every thread.`,
    experimental_schema: gatewayUrlSchema,
    default: "",
  };
}

export const baseUrlSettings = {
  anthropicUrl: urlSetting(ANTHROPIC),
  openaiUrl: urlSetting(OPENAI),
};

export function withCustomBaseUrl(
  base: Provider,
  url: () => string | undefined,
): Provider {
  const rule = BASE_URL_RULES.get(base.id);
  if (rule === undefined) {
    return base;
  }
  const routed = <M extends Model<Api>>(
    model: M,
    apiKey: string | undefined,
  ): M => {
    const custom = url();
    if (
      custom === undefined ||
      model.baseUrl === custom ||
      (apiKey !== undefined && rule.subscription(apiKey))
    ) {
      return model;
    }
    return { ...model, baseUrl: custom };
  };
  return {
    ...base,
    stream: ((model, context, options) =>
      base.stream(
        routed(model, options?.apiKey),
        context,
        options,
      )) as Provider["stream"],
    streamSimple: (model, context, options) =>
      base.streamSimple(routed(model, options?.apiKey), context, options),
  };
}
