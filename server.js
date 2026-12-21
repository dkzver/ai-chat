import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** SubQ API: ключ и лимиты — https://console.subq.ai, документация — https://docs.subq.ai */
const SUBQ_BASE_URL = "https://api.subq.ai/v1";
const DEFAULT_MODEL = "subq-savant-1.4";

const ROLES = new Set(["user", "assistant", "system"]);
const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;
const MAX_TOTAL_CHARS = 200_000;

function loadConfig() {
  const apiKey = (process.env.SUBQ_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("SUBQ_API_KEY не задан (получите ключ на https://console.subq.ai)");
  }

  const model = (process.env.AI_MODEL || DEFAULT_MODEL).trim();
  const baseUrl = (process.env.AI_BASE_URL || SUBQ_BASE_URL).trim().replace(/\/+$/, "");

  return { apiKey, model, baseUrl };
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
  return `SubQ API ответил ${response.status}${detail ? `: ${detail}` : ""}`;
}

async function openSubqStream(messages) {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({ model: config.model, messages, stream: true }),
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

async function* extractDeltas(body) {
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

    if (event.error) throw new Error(event.error.message || "Ошибка SubQ API");
    const delta = event.choices?.[0]?.delta?.content;
    if (delta) yield delta;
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
  res.json({ provider: "subq", model: config.model });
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
    upstream = await openSubqStream(messages);
  } catch (error) {
    console.error("[chat] Ошибка SubQ API:", error.message);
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
    for await (const delta of extractDeltas(upstream)) {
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

const port = Number(process.env.PORT) || 3002;
app.listen(port, () => {
  console.log(`AI Chat запущен: http://localhost:${port}`);
  console.log(`SubQ · модель: ${config.model}`);
});
