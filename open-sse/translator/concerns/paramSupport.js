import { getCapabilitiesForModel } from "../../providers/capabilities.js";

// Strip request params a given provider/model rejects upstream (e.g. HTTP 400).
// Config-driven: add a rule instead of scattering `delete body.x` across executors.

// Each rule: optional provider, regex match on model, list of params to drop.
// A param is removed only when it is present (!== undefined).
const STRIP_RULES = [
  // All Claude models: temperature deprecated/rejected upstream (Anthropic 400). #1748
  { match: /claude/i, drop: ["temperature"] },
  // GitHub Copilot gpt-5.4: temperature unsupported.
  { provider: "github", match: /gpt-5\.4/i, drop: ["temperature"] },
  // GitHub Copilot Claude (except opus/sonnet 4.6): thinking + reasoning_effort rejected. #713
  { provider: "github", match: (m) => /claude/i.test(m) && !/claude.*(opus|sonnet).*4\.6/i.test(m), drop: ["thinking", "reasoning_effort"] },
  // Cloudflare Workers AI: content must be plain string, rejects OpenAI content-part array (#1926)
  { provider: "cloudflare-ai", flattenContent: true },
  { provider: "volcengine-ark", match: /glm-5/i, clampToModelMaxOutput: true },
  // VolcEngine Ark caps the Kimi family at max_tokens <= 32768, but the model's
  // advertised ceiling is far higher (Kimi-K2.7-Code resolves to maxOutput 262144),
  // so clampToModelMaxOutput alone leaves it uncapped and the request 400s with
  // "integer above maximum value, expected <= 32768". Pin an explicit endpoint cap;
  // min() with the model ceiling still applies if a variant's own limit is lower.
  { provider: "volcengine-ark", match: /kimi/i, maxOutputCap: 32768, clampToModelMaxOutput: true },
  // Strict OpenAI-compatible validators reject unknown assistant-message fields.
  // Clients that talk to reasoning models (e.g. Hermes) echo the prior turn's
  // reasoning back on every assistant message; Groq answers 400 and Mistral 422
  // ("extra_forbidden") on it, which knocks these providers out of every
  // multi-turn combo. Providers that *require* the field (DeepSeek, Kimi) are
  // handled by reasoningContentInjector and are not listed here.
  { provider: "groq", dropMessageFields: ["reasoning_content", "reasoning", "reasoning_details"] },
  { provider: "mistral", dropMessageFields: ["reasoning_content", "reasoning", "reasoning_details"] },
  { provider: "cerebras", dropMessageFields: ["reasoning_content", "reasoning", "reasoning_details"] },
  // NVIDIA NIM treats `reasoning` and `reasoning_content` as aliases for one
  // field; sending both makes its deserializer report a duplicate field. Keep
  // the OpenAI canonical spelling on assistant history.
  // Also strip unsupported client metadata, Anthropic beta, thinking budget, and OpenAI extra params.
  {
    provider: "nvidia",
    drop: [
      "client_metadata",
      "prompt_cache_key",
      "service_tier",
      "anthropic_beta",
      "thinking_budget",
      "user_id",
      "custom_field",
    ],
    renameMessageFields: { reasoning: "reasoning_content" },
  },
  // OpenCode Go's relay rejects `response_format` for its deepseek family with HTTP
  // 400 — both json_schema and json_object — while glm / kimi / mimo / minimax /
  // qwen / grok / gpt on the same relay accept it. The rejection body is either a
  // bare model echo (`{"model":"deepseek-v4.1-flash"}`, which names neither the
  // field nor the reason) or "This response_format type is unavailable now", so a
  // client cannot classify it and keeps re-sending the field. Measured 2026-10-13
  // against /inference/go/openai/v1/chat/completions with one key: 12/12 structured calls 400,
  // 4/4 identical calls without the field 200.
  { provider: "opencode-go", match: /^deepseek/i, drop: ["response_format"] },
  // Current OpenAI models (gpt-5.x / gpt-6.x) reject `max_tokens` with HTTP 400
  // ("Use 'max_completion_tokens' instead"). Clients send `max_tokens`, so rename it.
  { provider: "openai", renameParams: { max_tokens: "max_completion_tokens" } },
];

// Test a rule's match (regex or predicate) against the model id.
function matches(rule, model) {
  if (!rule.match) return true;
  return typeof rule.match === "function" ? rule.match(model) : rule.match.test(model);
}

function clampNumber(body, key, ceiling) {
  if (typeof body[key] === "number" && Number.isFinite(body[key]) && body[key] > ceiling) {
    body[key] = ceiling;
  }
}

// Remove unsupported params from body in place; returns body.
export function stripUnsupportedParams(provider, model, body) {
  if (!model || !body || typeof body !== "object") return body;
  for (const rule of STRIP_RULES) {
    if (rule.provider && rule.provider !== provider) continue;
    if (!matches(rule, model)) continue;
    // Rename params (keeps an explicit target value if the client already sent one).
    for (const [from, to] of Object.entries(rule.renameParams || {})) {
      if (body[from] === undefined) continue;
      if (body[to] === undefined) body[to] = body[from];
      delete body[from];
    }
    for (const key of rule.drop || []) {
      if (body[key] !== undefined) delete body[key];
    }
    // Normalize and drop assistant-message fields (clients replay reasoning here).
    if ((rule.renameMessageFields || rule.dropMessageFields) && Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (!msg || msg.role !== "assistant") continue;
        for (const [from, to] of Object.entries(rule.renameMessageFields || {})) {
          if (msg[from] === undefined) continue;
          const existing = msg[to];
          if (existing === undefined || existing === null || (typeof existing === "string" && !existing.trim())) {
            msg[to] = msg[from];
          }
          delete msg[from];
        }
        for (const key of rule.dropMessageFields || []) {
          if (msg[key] !== undefined) delete msg[key];
        }
      }
    }
    // CF Workers AI oneOf root schema only accepts content as plain string (#1926)
    if (rule.flattenContent && Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        if (msg && Array.isArray(msg.content)) {
          msg.content = msg.content
            .map(b => (b?.type === "text" && typeof b.text === "string") ? b.text : "")
            .join("");
        }
      }
    }
    if (rule.clampToModelMaxOutput || Number.isFinite(rule.maxOutputCap)) {
      const modelCeiling = getCapabilitiesForModel(provider, model).maxOutput;
      const candidates = [];
      if (rule.clampToModelMaxOutput && Number.isFinite(modelCeiling) && modelCeiling > 0) {
        candidates.push(modelCeiling);
      }
      if (Number.isFinite(rule.maxOutputCap) && rule.maxOutputCap > 0) {
        candidates.push(rule.maxOutputCap);
      }
      if (candidates.length > 0) {
        const ceiling = Math.min(...candidates);
        clampNumber(body, "max_tokens", ceiling);
        clampNumber(body, "max_completion_tokens", ceiling);
        clampNumber(body, "max_output_tokens", ceiling);
      }
    }
  }
  return body;
}

// Normalize the max-output-token field for user-added OpenAI-compatible nodes.
// Many compatible servers (Ollama, llama.cpp, LM Studio, older vLLM) read only
// `max_tokens` and silently fall back to their own default — Ollama's default
// `num_predict` is 1024 — when the client sends `max_completion_tokens`. Clients
// such as OMP send `max_completion_tokens`, so those gateways truncate every
// response at 1024 tokens even though the model advertises 64000.
//
// Default target is `max_tokens`. A node whose upstream requires the newer field
// opts out with providerSpecificData.maxTokensField="max_completion_tokens".
export function normalizeMaxTokensField(provider, model, body, credentials) {
  if (typeof provider !== "string" || !provider.startsWith("openai-compatible-")) return body;
  if (!body || typeof body !== "object") return body;

  const target = credentials?.providerSpecificData?.maxTokensField === "max_completion_tokens"
    ? "max_completion_tokens"
    : "max_tokens";
  const source = target === "max_tokens" ? "max_completion_tokens" : "max_tokens";

  if (body[target] === undefined && typeof body[source] === "number" && Number.isFinite(body[source])) {
    body[target] = body[source];
  }
  // Never send both: strict validators reject the sibling field.
  if (body[target] !== undefined && body[source] !== undefined) delete body[source];

  const ceiling = getCapabilitiesForModel(provider, model).maxOutput;
  if (Number.isFinite(ceiling) && ceiling > 0) clampNumber(body, target, ceiling);
  return body;
}

// Normalize the reasoning-toggle shape for user-added OpenAI-compatible nodes.
//
// 9Router writes the provider-native thinking block for the model's family
// (deepseek → thinking:{type:"enabled"} + reasoning_effort, zai →
// enable_thinking, qwen → enable_thinking + thinking_budget, claude-adaptive →
// output_config). A compatible relay is free to accept a different shape for
// the same family, and the mismatch is a hard 400:
//
//   lebrel (attested.lebrel.ai): {"code":"invalid_request_error",
//   "message":"thinking must be boolean"} — it wants thinking:true|false.
//
// The per-node opt-in lives in providerSpecificData.thinkingShape:
//   "default" — send 9Router's native shape (unchanged, the default)
//   "boolean" — collapse thinking:{type} into thinking:true|false
//   "openai"   — drop the thinking field entirely, keep reasoning_effort
//
// Measured against lebrel with a real key (2026-11-27): thinking:{type} → 400,
// thinking:true → 200, thinking:false → 200, reasoning_effort alone → 200.
export function normalizeThinkingShape(provider, model, body, credentials) {
  if (typeof provider !== "string" || !provider.startsWith("openai-compatible-")) return body;
  if (!body || typeof body !== "object") return body;

  const shape = credentials?.providerSpecificData?.thinkingShape;
  if (!shape || shape === "default") return body;

  if (shape === "boolean") {
    const t = body.thinking;
    if (t && typeof t === "object" && !Array.isArray(t)) {
      const type = typeof t.type === "string" ? t.type.toLowerCase() : "";
      body.thinking = type === "disabled" ? false : true;
    } else if (typeof t === "string") {
      body.thinking = t.toLowerCase() !== "disabled";
    }
  } else if (shape === "openai") {
    // Strict OpenAI-shaped hosts reject an unknown `thinking` member outright.
    delete body.thinking;
    delete body.thinkingConfig;
    delete body.enable_thinking;
    delete body.thinking_budget;
    delete body.output_config;
    if (body.params && typeof body.params === "object") delete body.params.thinking;
  }

  return body;
}
