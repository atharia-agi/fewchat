import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideWithProvider, DEFAULT_GROQ_MODEL, DEFAULT_NIM_MODEL, GROQ_ENDPOINT, NIM_ENDPOINT, resolveProvider } from "../src/brain";

const DECISION_JSON = JSON.stringify({ action: "reply", bubbles: ["halo kak, ini yang kakak minta"], stage: "lead", note: "" });

let calls: { url: string; body: Record<string, unknown> }[] = [];
beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return Response.json({ choices: [{ message: { content: DECISION_JSON } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const history = [{ id: 1, subscriber_id: "1", role: "lead" as const, text: "komen WEB", created_at: 0, mid: null }];

describe("AI providers", () => {
  it("resolveProvider defaults to anthropic and needs its key", () => {
    expect(resolveProvider({})).toBeNull();
    expect(resolveProvider({ ANTHROPIC_API_KEY: "sk-ant-x" })?.provider).toBe("anthropic");
    expect(resolveProvider({ AI_PROVIDER: "groq", GROQ_API_KEY: "gsk_x" })?.provider).toBe("groq");
    expect(resolveProvider({ AI_PROVIDER: "nim", NIM_API_KEY: "nvapi-x" })?.provider).toBe("nim");
    expect(resolveProvider({ AI_PROVIDER: "wat" as never, ANTHROPIC_API_KEY: "sk-ant-x" })?.provider).toBe("anthropic");
    expect(resolveProvider({ AI_PROVIDER: "groq" })).toBeNull();
  });

  it("Groq answers the same decision shape over its OpenAI-compatible endpoint", async () => {
    const d = await decideWithProvider({ provider: "groq", apiKey: "gsk_x" }, "Sam", history);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(GROQ_ENDPOINT);
    expect(calls[0].body.model).toBe(DEFAULT_GROQ_MODEL);
    expect(d.action).toBe("reply");
    expect(d.bubbles).toEqual(["halo kak, ini yang kakak minta"]);
  });

  it("NIM uses its endpoint and the configured model", async () => {
    const d = await decideWithProvider({ provider: "nim", apiKey: "nvapi-x", modelNim: "meta/llama-3.3-70b-instruct" }, "Sam", history);
    expect(calls[0].url).toBe(NIM_ENDPOINT);
    expect(calls[0].body.model).toBe("meta/llama-3.3-70b-instruct");
    expect(d.stage).toBe("lead");
  });

  it("NIM falls back to the default model when none is configured", async () => {
    await decideWithProvider({ provider: "nim", apiKey: "nvapi-x" }, "Sam", history);
    expect(calls[0].body.model).toBe(DEFAULT_NIM_MODEL);
  });

  it("a provider error throws instead of returning a made-up decision", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "bad key" } }, { status: 401 })));
    await expect(decideWithProvider({ provider: "groq", apiKey: "bad" }, "Sam", history)).rejects.toThrow(/groq 401/);
  });
});
