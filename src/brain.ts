import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { KNOWLEDGE } from "./knowledge";
import { SYSTEM_PROMPT } from "./prompt";
import type { Message } from "./db";
import type { Meter } from "./usage";
import { capAddress, leanedOn } from "./voice";

export const STAGES = ["opener", "lead", "qualify", "pitch", "link_sent", "joined", "closed"] as const;

// AI providers. Anthropic (Claude) is the original and the default. NIM (NVIDIA) and
// Groq speak the same OpenAI-compatible chat API, so both go through one fetch call
// below. The provider is picked by the AI_PROVIDER var (anthropic | nim | groq) and
// its key is a Worker secret, never a file. Off by default either way: the console's
// autopilot switch still decides whether anything is drafted at all, and the
// transcript is only sent to the provider when autopilot is on, exactly like Claude.
export type AIProvider = "anthropic" | "nim" | "groq";
export const NIM_ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions";
export const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
export const DEFAULT_NIM_MODEL = "meta/llama-3.3-70b-instruct";
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";

export interface AIProviderConfig {
  provider: AIProvider;
  apiKey: string;
  modelNim?: string;
  modelGroq?: string;
}

export interface ProviderEnv {
  AI_PROVIDER?: string;
  ANTHROPIC_API_KEY?: string;
  NIM_API_KEY?: string;
  GROQ_API_KEY?: string;
  AI_MODEL_NIM?: string;
  AI_MODEL_GROQ?: string;
}

const providerKey = (env: ProviderEnv, provider: AIProvider): string => (provider === "nim" ? env.NIM_API_KEY ?? "" : provider === "groq" ? env.GROQ_API_KEY ?? "" : env.ANTHROPIC_API_KEY ?? "");

// Which provider the install uses, and its key. Null when that provider has no key.
export function resolveProvider(env: ProviderEnv): AIProviderConfig | null {
  const provider = (env.AI_PROVIDER === "nim" || env.AI_PROVIDER === "groq" ? env.AI_PROVIDER : "anthropic") as AIProvider;
  const apiKey = providerKey(env, provider);
  if (!apiKey) return null;
  return { provider, apiKey, modelNim: env.AI_MODEL_NIM, modelGroq: env.AI_MODEL_GROQ };
}

export const Decision = z.object({
  action: z.enum(["reply", "stop", "react", "handoff", "flag"]),
  bubbles: z.array(z.string()),
  stage: z.enum(STAGES),
  note: z.string(),
});
export type Decision = z.infer<typeof Decision>;

const DECISION_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["reply", "stop", "react", "handoff", "flag"] },
    bubbles: { type: "array", items: { type: "string" } },
    stage: { type: "string", enum: [...STAGES] },
    note: { type: "string" },
  },
  required: ["action", "bubbles", "stage", "note"],
  additionalProperties: false,
};

// Asked instead of "Write your next move" when the bot spoke last and the lead went quiet.
export const FOLLOW_UP_ASK =
  "They haven't answered your last message in a few hours. Bump it with ONE tiny bubble, like \"?\" or \"yo did u see my last msg ^\" or \"u still around?\". Nothing else: no new question, no recap, never refer to what you asked (no \"no rush on that\"). Don't reuse a bump you already sent in this thread. If a nudge would be pushy or pointless, return action \"stop\" with no bubbles.";

export function renderTranscript(name: string | null, history: Message[], ask = "Write your next move.", customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = []): string {
  const lines = history.map((m) => `${m.role === "lead" ? "THEM" : "YOU"}: ${m.text}`);
  const guide = magnet ? `\nLead magnet: they asked for "${magnet}" ({{GUIDE_LINK}} sends its link)` : "";
  const catalog = free.length ? `\n\nFree stuff you can send when they ask for it:\n${free.map((m) => `- ${m.name}: {{GUIDE_LINK:${m.id}}}`).join("\n")}` : "";
  const worn = leanedOn(history);
  const skip = worn.length ? `\nWords you've leaned on lately (don't use them in this reply): ${worn.join(", ")}` : "";
  return `Lead: ${name || "unknown"}${customer ? `\nCustomer: ${customer}` : ""}${guide}${catalog}\n\nConversation so far (oldest first):\n${lines.join("\n")}\n${skip}\n${ask}`;
}

// Bubbles must never carry a raw URL or em dash; the link only goes out via the placeholder.
export function cleanBubbles(bubbles: string[]): string[] {
  return bubbles
    .map((b) => b.replace(/—/g, ",").replace(/\s+,/g, ",").trim())
    .filter((b) => b.length > 0)
    .slice(0, 4);
}

export async function decide(apiKey: string, name: string | null, history: Message[], ask?: string, customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = [], live = "", log?: Meter): Promise<Decision> {
  return decideWithProvider({ provider: "anthropic", apiKey }, name, history, ask, customer, magnet, free, live, log);
}

// Same decision, from whichever provider is configured. NIM and Groq take the same
// system prompt, knowledge, and transcript as Claude, and answer the same JSON schema.
export async function decideWithProvider(cfg: AIProviderConfig, name: string | null, history: Message[], ask?: string, customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = [], live = "", log?: Meter): Promise<Decision> {
  if (cfg.provider === "anthropic") return decideAnthropic(cfg.apiKey, name, history, ask, customer, magnet, free, live, log);
  const endpoint = cfg.provider === "nim" ? NIM_ENDPOINT : GROQ_ENDPOINT;
  const model = cfg.provider === "nim" ? cfg.modelNim || DEFAULT_NIM_MODEL : cfg.modelGroq || DEFAULT_GROQ_MODEL;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "system", content: KNOWLEDGE },
        ...(live ? [{ role: "system", content: live }] : []),
        { role: "user", content: renderTranscript(name, history, ask, customer, magnet, free) },
      ],
      temperature: 0.7,
      response_format: { type: "json_object" },
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number }; error?: { message?: string } };
  if (!res.ok) throw new Error(`${cfg.provider} ${res.status}: ${body.error?.message ?? "request failed"}`);
  const usage = body.usage ?? {};
  await log?.({ model, usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } as Parameters<NonNullable<typeof log>>[0]);
  const text = body.choices?.[0]?.message?.content ?? "";
  const decision = Decision.parse(JSON.parse(text));
  return { ...decision, bubbles: capAddress(cleanBubbles(decision.bubbles), history) };
}

async function decideAnthropic(apiKey: string, name: string | null, history: Message[], ask?: string, customer: string | null = null, magnet: string | null = null, free: { id: number; name: string }[] = [], live = "", log?: Meter): Promise<Decision> {
  const client = new Anthropic({ apiKey });
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: DECISION_SCHEMA } },
    system: [
      { type: "text", text: SYSTEM_PROMPT },
      { type: "text", text: KNOWLEDGE, cache_control: { type: "ephemeral" } },
      ...(live ? [{ type: "text" as const, text: live }] : []),
    ],
    messages: [{ role: "user", content: renderTranscript(name, history, ask, customer, magnet, free) }],
  });
  await log?.(response);
  if (response.stop_reason === "refusal") {
    return { action: "handoff", bubbles: [], stage: "lead", note: "model declined to answer this thread" };
  }
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  const decision = Decision.parse(JSON.parse(text));
  return { ...decision, bubbles: capAddress(cleanBubbles(decision.bubbles), history) };
}
