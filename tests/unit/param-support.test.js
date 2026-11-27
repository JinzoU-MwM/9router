import { describe, it, expect } from "vitest";

import { stripUnsupportedParams, normalizeMaxTokensField, normalizeThinkingShape } from "../../open-sse/translator/concerns/paramSupport.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("stripUnsupportedParams", () => {
  it("flattens Cloudflare AI OpenAI content-part arrays", () => {
    const body = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hello " },
            { type: "image_url", image_url: { url: "data:image/png;base64,xx" } },
            { type: "text", text: "world" },
          ],
        },
      ],
    };

    expect(() => stripUnsupportedParams("cloudflare-ai", "@cf/meta/llama-3.1-8b-instruct", body)).not.toThrow();
    expect(body.messages[0].content).toBe("hello world");
  });

  it("still drops unsupported GitHub model params", () => {
    const body = { temperature: 0.7, top_p: 1 };

    stripUnsupportedParams("github", "gpt-5.4", body);

    expect(body).toEqual({ top_p: 1 });
  });

  it("clamps VolcEngine Ark GLM max token fields to the model output ceiling", () => {
    const body = {
      max_tokens: 131072,
      max_completion_tokens: 131072,
      max_output_tokens: 131072,
    };

    stripUnsupportedParams("volcengine-ark", "GLM-5.2", body);

    expect(body).toEqual({
      max_tokens: 128000,
      max_completion_tokens: 128000,
      max_output_tokens: 128000,
    });
  });

  it("keeps VolcEngine Ark GLM max tokens when already under the ceiling", () => {
    const body = { max_tokens: 64000 };

    stripUnsupportedParams("volcengine-ark", "GLM-5.2", body);

    expect(body.max_tokens).toBe(64000);
  });

  it("drops replayed reasoning fields from assistant messages for strict providers", () => {
    const makeBody = () => ({
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "hello",
          reasoning_content: "thinking...",
          reasoning: "thinking...",
          reasoning_details: [{ text: "thinking..." }],
          tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
        },
        { role: "user", content: "again", reasoning_content: "user-side field stays" },
      ],
    });

    for (const [provider, model] of [
      ["groq", "openai/gpt-oss-120b"],
      ["mistral", "codestral-latest"],
      ["cerebras", "gpt-oss-120b"],
    ]) {
      const body = makeBody();
      stripUnsupportedParams(provider, model, body);
      expect(body.messages[1]).toEqual({
        role: "assistant",
        content: "hello",
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      });
      // only assistant turns are touched
      expect(body.messages[2].reasoning_content).toBe("user-side field stays");
    }
  });

  it("leaves reasoning fields alone for providers that accept or require them", () => {
    const body = {
      messages: [{ role: "assistant", content: "hello", reasoning_content: "thinking..." }],
    };

    stripUnsupportedParams("deepseek", "deepseek-reasoner", body);
    stripUnsupportedParams("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free", body);

    expect(body.messages[0].reasoning_content).toBe("thinking...");
  });

  it("normalizes NVIDIA reasoning aliases before DeepSeek placeholder injection", () => {
    const body = {
      messages: [
        { role: "assistant", content: "", reasoning: "alias", reasoning_content: "canonical" },
        { role: "assistant", content: "", reasoning: "alias only" },
        { role: "assistant", content: "", reasoning_content: "canonical only" },
      ],
    };

    const transformed = new DefaultExecutor("nvidia").transformRequest(
      "deepseek-ai/deepseek-v4-pro",
      body,
      true,
      {},
    );

    expect(transformed.messages).toEqual([
      { role: "assistant", content: "", reasoning_content: "canonical" },
      { role: "assistant", content: "", reasoning_content: "alias only" },
      { role: "assistant", content: "", reasoning_content: "canonical only" },
    ]);
  });

  it("drops response_format for OpenCode Go's deepseek family (both json_schema and json_object)", () => {
    const formats = [
      { type: "json_schema", json_schema: { name: "session_title", strict: true, schema: { type: "object" } } },
      { type: "json_object" },
    ];

    for (const model of ["deepseek-v4.1-flash", "deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro"]) {
      for (const response_format of formats) {
        const body = { messages: [{ role: "user", content: "hi" }], response_format };
        stripUnsupportedParams("opencode-go", model, body);
        expect(body.response_format).toBeUndefined();
        expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
      }
    }
  });

  it("keeps response_format for OpenCode Go models that serve it", () => {
    const response_format = { type: "json_schema", json_schema: { name: "t", schema: { type: "object" } } };

    for (const model of ["glm-5.3-flash", "glm-5.3", "kimi-k3", "mimo-v2.6-flash", "minimax-m3", "qwen3.8-flash", "grok-4.7", "muse-spark-1.3-contributor"]) {
      const body = { messages: [{ role: "user", content: "hi" }], response_format };
      stripUnsupportedParams("opencode-go", model, body);
      expect(body.response_format).toBe(response_format);
    }
  });

  it("leaves response_format alone for other providers fronting deepseek ids", () => {
    const response_format = { type: "json_schema", json_schema: { name: "t", schema: { type: "object" } } };

    for (const [provider, model] of [
      ["deepseek", "deepseek-reasoner"],
      ["opencode-zen", "deepseek-v4.1-flash"],
      ["openrouter", "deepseek/deepseek-v3.2"],
    ]) {
      const body = { messages: [{ role: "user", content: "hi" }], response_format };
      stripUnsupportedParams(provider, model, body);
      expect(body.response_format).toBe(response_format);
    }
  });

  it("renames max_tokens to max_completion_tokens for the openai provider", () => {
    const body = { max_tokens: 50, temperature: 1 };

    stripUnsupportedParams("openai", "gpt-6-luna", body);

    expect(body).toEqual({ max_completion_tokens: 50, temperature: 1 });
  });

  it("keeps an explicit max_completion_tokens when both are sent to openai", () => {
    const body = { max_tokens: 50, max_completion_tokens: 80 };

    stripUnsupportedParams("openai", "gpt-6-luna", body);

    expect(body).toEqual({ max_completion_tokens: 80 });
  });

  it("leaves max_tokens untouched for other providers", () => {
    const body = { max_tokens: 50 };

    stripUnsupportedParams("groq", "qwen/qwen3.6-27b", body);

    expect(body).toEqual({ max_tokens: 50 });
  });
});

describe("normalizeMaxTokensField", () => {
  const PROVIDER = "openai-compatible-chat-492eb97c-f3ff-48ae-b46d-5a68c05bbff6";

  it("translates max_completion_tokens to max_tokens for openai-compatible nodes", () => {
    const body = { max_completion_tokens: 1024 };

    normalizeMaxTokensField(PROVIDER, "qwen35-9b-fast:latest", body, null);

    expect(body.max_tokens).toBe(1024);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it("keeps max_tokens when the client already sent it and drops the sibling", () => {
    const body = { max_tokens: 4096, max_completion_tokens: 1024 };

    normalizeMaxTokensField(PROVIDER, "qwen35-9b-fast:latest", body, null);

    expect(body.max_tokens).toBe(4096);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it("honours the per-node maxTokensField opt-out", () => {
    const body = { max_tokens: 2048 };
    const credentials = { providerSpecificData: { maxTokensField: "max_completion_tokens" } };

    normalizeMaxTokensField(PROVIDER, "gpt-5.6-sol", body, credentials);

    expect(body.max_completion_tokens).toBe(2048);
    expect(body.max_tokens).toBeUndefined();
  });

  it("clamps the translated field to the model output ceiling", () => {
    const body = { max_completion_tokens: 500000 };

    normalizeMaxTokensField(PROVIDER, "qwen35-9b-fast:latest", body, null);

    expect(body.max_tokens).toBe(64000);
  });

  it("leaves non-compatible providers untouched", () => {
    const body = { max_completion_tokens: 1024 };

    normalizeMaxTokensField("openai", "gpt-5.6-sol", body, null);

    expect(body).toEqual({ max_completion_tokens: 1024 });
  });
});

describe("normalizeThinkingShape", () => {
  const PROVIDER = "openai-compatible-chat-492eb97c-f3ff-48ae-b46d-5a68c05bbff6";
  const CRED_BOOLEAN = { providerSpecificData: { thinkingShape: "boolean" } };
  const CRED_OPENAI = { providerSpecificData: { thinkingShape: "openai" } };

  it("leaves the native shape alone when no opt-in is set", () => {
    const body = { thinking: { type: "enabled" }, reasoning_effort: "low" };

    normalizeThinkingShape(PROVIDER, "deepseek-v4.1-flash", body, null);

    expect(body).toEqual({ thinking: { type: "enabled" }, reasoning_effort: "low" });
  });

  it("collapses thinking:{type} into a boolean for the boolean opt-in", () => {
    const body = { thinking: { type: "enabled" }, reasoning_effort: "low" };

    normalizeThinkingShape(PROVIDER, "deepseek-v4.1-flash", body, CRED_BOOLEAN);

    expect(body).toEqual({ thinking: true, reasoning_effort: "low" });
  });

  it("maps the disabled type to false", () => {
    const body = { thinking: { type: "disabled" } };

    normalizeThinkingShape(PROVIDER, "deepseek-v4.1-flash", body, CRED_BOOLEAN);

    expect(body.thinking).toBe(false);
  });

  it("drops the thinking field entirely for the openai opt-in", () => {
    const body = {
      thinking: { type: "enabled" },
      enable_thinking: true,
      thinking_budget: 8192,
      output_config: { effort: "high" },
      reasoning_effort: "low",
      params: { thinking: { type: "enabled" } },
    };

    normalizeThinkingShape(PROVIDER, "deepseek-v4.1-flash", body, CRED_OPENAI);

    expect(body).toEqual({ reasoning_effort: "low", params: {} });
  });

  it("leaves non-compatible providers untouched", () => {
    const body = { thinking: { type: "enabled" } };

    normalizeThinkingShape("openai", "gpt-5.6-sol", body, CRED_BOOLEAN);

    expect(body).toEqual({ thinking: { type: "enabled" } });
  });
});

describe("DefaultExecutor applies the thinking-shape opt-in", () => {
  const PROVIDER = "openai-compatible-chat-492eb97c-f3ff-48ae-b46d-5a68c05bbff6";

  it("sends thinking:true instead of thinking:{type} when the node opts in", () => {
    const ex = new DefaultExecutor(PROVIDER);
    const body = { model: "deepseek-v4.1-flash", thinking: { type: "enabled" }, reasoning_effort: "low" };
    const credentials = { apiKey: "sk-test", providerSpecificData: { thinkingShape: "boolean" } };

    const out = ex.transformRequest("deepseek-v4.1-flash", body, false, credentials);

    expect(out.thinking).toBe(true);
    expect(out.reasoning_effort).toBe("low");
  });

  it("keeps the native shape when the node does not opt in", () => {
    const ex = new DefaultExecutor(PROVIDER);
    const body = { model: "deepseek-v4.1-flash", thinking: { type: "enabled" }, reasoning_effort: "low" };
    const credentials = { apiKey: "sk-test", providerSpecificData: {} };

    const out = ex.transformRequest("deepseek-v4.1-flash", body, false, credentials);

    expect(out.thinking).toEqual({ type: "enabled" });
  });
});
