import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Пресеты провайдеров.
 * kind "openai"    -> POST {baseUrl}/chat/completions (OpenAI-совместимый API)
 * kind "anthropic" -> POST {baseUrl}/v1/messages (собственный API Anthropic)
 */
const PROVIDERS = {
  openai: { kind: "openai", baseUrl: "https://api.openai.com/v1" },
  openrouter: { kind: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  groq: { kind: "openai", baseUrl: "https://api.groq.com/openai/v1" },
  deepseek: { kind: "openai", baseUrl: "https://api.deepseek.com/v1" },
  together: { kind: "openai", baseUrl: "https://api.together.xyz/v1" },
  mistral: { kind: "openai", baseUrl: "https://api.mistral.ai/v1" },
  ollama: { kind: "openai", baseUrl: "http://localhost:11434/v1", keyOptional: true },
  anthropic: { kind: "anthropic", baseUrl: "https://api.anthropic.com" },
  custom: { kind: "openai", baseUrl: "" },
};

const ROLES = new Set(["user", "assistant", "system"]);
const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;
const MAX_TOTAL_CHARS = 200_000;

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function loadConfig() {
  const provider = (process.env.AI_PROVIDER || "openai").trim().toLowerCase();
  const preset = PROVIDERS[provider];
  if (!preset) {
    throw new Error(
      `AI_PROVIDER: неизвестный провайдер "${provider}". Поддерживаются: ${Object.keys(PROVIDERS).join(", ")}`,
    );
  }

  const model = (process.env.AI_MODEL || "").trim();
  if (!model) {
    throw new Error("AI_MODEL не задан (например: gpt-4o-mini, llama-3.3-70b-versatile, claude-sonnet-4-5)");
  }

  const baseUrl = (process.env.AI_BASE_URL || preset.baseUrl || "").trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error(`AI_BASE_URL обязателен для AI_PROVIDER=${provider}`);
  }

  const apiKey = (process.env.AI_API_KEY || "").trim();
  if (!apiKey && !preset.keyOptional) {
    throw new Error("AI_API_KEY не задан");
  }

  const maxTokens = clampInt(process.env.AI_MAX_TOKENS, 1024, 1, 32_000);

  return { provider, kind: preset.kind, model, baseUrl, apiKey, maxTokens };
}

function normalizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_MESSAGES) return null;

  const messages = [];
  let totalChars = 0;

  for (const item of input) {
    if (!item || typeof item !== "object") return null;
    const { role } = item;
    const content = typeof item.content === "string" ? item.content.trim() : "";
    if (!ROLES.has(role) || !content || content.length > MAX_CHARS_PER_MESSAGE) return null;
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) return null;
    messages.push({ role, content });
  }

  return messages;
}

async function readErrorMessage(response) {
  let detail = "";
  try {
    const text = await response.text();
    try {
      const json = JSON.parse(text);
      detail = json?.error?.message || json?.message || text;
    } catch {
      detail = text;
    }
  } catch {
    // ignore body read errors
  }
  detail = String(detail).slice(0, 500).trim();
  return `Провайдер ответил ${response.status}${detail ? `: ${detail}` : ""}`;
}

async function openOpenAIStream(messages) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: config.model, messages, stream: true }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return response.body;
}

function mergeConsecutive(messages) {
  const merged = [];
  for (const message of messages) {
    const last = merged[merged.length - 1];
    if (last && last.role === message.role) {
      last.content += `\n\n${message.content}`;
    } else {
      merged.push({ ...message });
    }
  }
  return merged;
}

async function openAnthropicStream(messages) {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const chat = mergeConsecutive(messages.filter((m) => m.role !== "system"));
  if (chat.length === 0) throw new Error("Нужно хотя бы одно сообщение пользователя или ассистента");

  const payload = {
    model: config.model,
    max_tokens: config.maxTokens,
    messages: chat,
    stream: true,
  };
  if (system) payload.system = system;

  const response = await fetch(`${config.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  return response.body;
}

async function* sseLines(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      yield line;
    }
  }
  if (buffer.trim()) yield buffer.trim();
}

async function* extractDeltas(kind, body) {
  for await (const line of sseLines(body)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;

    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }

    if (kind === "openai") {
      if (event.error) throw new Error(event.error.message || "Ошибка провайдера");
      const delta = event.choices?.[0]?.delta?.content;
      if (delta) yield delta;
    } else {
      if (event.type === "error") throw new Error(event.error?.message || "Ошибка провайдера");
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
        yield event.delta.text;
      }
    }
  }
}

const config = loadConfig();
const app = express();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/healthz", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/config", (_req, res) => {
  res.json({ provider: config.provider, model: config.model });
});

app.post("/api/chat", async (req, res) => {
  const messages = normalizeMessages(req.body?.messages);
  if (!messages) {
    return res.status(400).json({
      error: "messages: ожидается непустой массив { role, content } (роли: user, assistant, system)",
    });
  }

  let upstream;
  try {
    upstream = config.kind === "anthropic" ? await openAnthropicStream(messages) : await openOpenAIStream(messages);
  } catch (error) {
    console.error("[chat] Ошибка провайдера:", error.message);
    return res.status(502).json({ error: error.message });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  res.on("close", () => {
    closed = true;
  });

  try {
    for await (const delta of extractDeltas(config.kind, upstream)) {
      if (closed) break;
      res.write(`data: ${JSON.stringify({ delta })}\n\n`);
    }
    if (!closed) res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
  } catch (error) {
    console.error("[chat] Ошибка стрима:", error.message);
    if (!closed) res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
  } finally {
    res.end();
  }
});

app.use((error, _req, res, _next) => {
  if (error?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Некорректный JSON в теле запроса" });
  }
  console.error("[server]", error);
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`AI Chat запущен: http://localhost:${port}`);
  console.log(`Провайдер: ${config.provider} · модель: ${config.model}`);
});
