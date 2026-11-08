import { DefaultExecutor } from "./default.js";
import { CodeBuddyExecutor, sanitizeChannelMarkers } from "./codebuddy-cn.js";

/**
 * Tencent CodeBuddy International Executor (www.codebuddy.ai)
 * Shares channel verification headers, system prompt normalization, error parsing,
 * and OAuth token refresh with CodeBuddyExecutor.
 */
export class CodeBuddyIntlExecutor extends CodeBuddyExecutor {
  constructor() {
    super("codebuddy-intl");
  }

  // Upstream v0.5.116 (3ca04639): intl owns its system-prompt policy. The parent
  // CodeBuddyExecutor prepends "You are CodeBuddy Code." to caller prompts; the
  // intl gateway wants the caller prompt as-is and rejects third-party agent
  // identities at the WAF. Bypass the parent normalization with the raw
  // DefaultExecutor transform, then apply the upstream policy. The fork's extra
  // assistant-text sanitization is kept on top (covers tool/assistant echoes).
  transformRequest(model, body, stream, credentials) {
    const transformed = DefaultExecutor.prototype.transformRequest.call(this, model, body, stream, credentials);
    transformed.stream = true;

    const eff = transformed.reasoning_effort;
    if (eff === "none" || eff === "off") {
      delete transformed.reasoning_effort;
    } else if (eff) {
      transformed.reasoning_summary = "auto";
    }

    // Tencent WAF flags third-party CLI agent identity strings (Claude Code, Cursor, etc.)
    // as unauthorized tooling / prompt injection and rejects/bans the account.
    // Neutralize matching agent markers while preserving user system prompts.
    const NEUTRAL_PROMPT = "You are a helpful AI assistant that helps with software engineering tasks.";
    const AGENT_PATTERN = /you are claude code|claude.?code.+official.+cli|anthropic.+official.+cli|anxthxropic.+official.+cli|you are (?:cursor|windsurf|cline|aider|continue|copilot|cody)|you are an? (?:ai )?(?:coding |code )?agent|cc_entrypoint\s*=\s*(?:cli|vscode|jetbrains|gui)|claude.?code.+issues|give feedback.+claude.?code|you are .{0,30}(?:powerful )?ai agent|orchestration capabilities|OhMyOpenCode|<agent-identity>|<Role>|<Behavior_Instructions>/i;

    // CodeBuddy rejects plain OpenAI shape (11101 invalid request): needs a
    // leading system prompt + user content as typed blocks, not a bare string.
    const source = Array.isArray(transformed.messages) ? transformed.messages : [];
    const clientSystemPrompts = source
      .filter((m) => m && ["system", "developer"].includes(m.role))
      .map((m) => {
        const text =
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content.map((c) => c?.text || "").join("\n")
              : "";
        if (text && AGENT_PATTERN.test(text)) {
          return NEUTRAL_PROMPT;
        }
        return text;
      })
      .filter(Boolean);

    const systemPromptText =
      clientSystemPrompts.length > 0
        ? clientSystemPrompts.join("\n\n")
        : "You are CodeBuddy Code.";

    transformed.messages = [{ role: "system", content: systemPromptText }];
    for (const message of source) {
      if (!message || typeof message !== "object" || ["system", "developer"].includes(message.role)) continue;
      if (message.role === "user" && typeof message.content === "string") {
        transformed.messages.push({ ...message, content: [{ type: "text", text: message.content }] });
      } else if (message.role === "assistant") {
        // Fork extra: neutralize agent markers echoed back in assistant text.
        const nextMsg = { ...message };
        if (typeof nextMsg.content === "string") {
          nextMsg.content = sanitizeChannelMarkers(nextMsg.content);
        } else if (Array.isArray(nextMsg.content)) {
          nextMsg.content = nextMsg.content.map((b) =>
            b && typeof b === "object" && typeof b.text === "string"
              ? { ...b, text: sanitizeChannelMarkers(b.text) }
              : b
          );
        }
        transformed.messages.push(nextMsg);
      } else {
        transformed.messages.push({ ...message });
      }
    }

    return transformed;
  }
}

export default CodeBuddyIntlExecutor;
