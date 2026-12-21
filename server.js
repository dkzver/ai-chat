import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTelegram, publishToChannel, safeEqual } from "./telegram.js";
import { generateChannelPost, splitRedditPost } from "./post.js";
import { postToReddit } from "./reddit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** SubQ API: ключ и лимиты — https://console.subq.ai, документация — https://docs.subq.ai */
const SUBQ_BASE_URL = "https://api.subq.ai/v1";
const DEFAULT_MODEL = "subq-savant-1.4";

/** Провайдеры: ключ берётся из keyEnv, модель по умолчанию — из defaultModel. */
const PROVIDERS = {
  subq: { baseUrl: SUBQ_BASE_URL, keyEnv: "SUBQ_API_KEY", defaultModel: DEFAULT_MODEL, hint: "получите ключ на https://console.subq.ai" },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    defaultModel: "nvidia/nemotron-3.5-lightning",
    hint: "получите ключ на https://openrouter.ai/keys",
  },
  nvidia: {
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keyEnv: "NVIDIA_API_KEY",
    defaultModel: "nvidia/nemotron-3.5-lightning-30b-a3b",
    hint: "получите ключ на https://build.nvidia.com",
  },
};

const ROLES = new Set(["user", "assistant", "system"]);
const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;
const MAX_TOTAL_CHARS = 200_000;

function loadConfig() {
  const provider = (process.env.AI_PROVIDER || "subq").trim().toLowerCase();
  const preset = PROVIDERS[provider];
  if (!preset) {
    throw new Error(`AI_PROVIDER: неизвестный провайдер "${provider}". Поддерживаются: ${Object.keys(PROVIDERS).join(", ")}`);
  }

  const apiKey = (process.env[preset.keyEnv] || "").trim();
  if (!apiKey) {
    throw new Error(`${preset.keyEnv} не задан (${preset.hint})`);
  }

  const model = (process.env.AI_MODEL || preset.defaultModel).trim();
  if (!model) {
    throw new Error("AI_MODEL не задан");
  }
  const baseUrl = (process.env.AI_BASE_URL || preset.baseUrl).trim().replace(/\/+$/, "");

  const telegramToken = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const telegramSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  const telegramChannelIds = (process.env.TELEGRAM_CHANNEL_ID || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const telegramChannelId = telegramChannelIds[0] || "";
  const telegramAdminId = (process.env.TELEGRAM_ADMIN_ID || "").trim();
  const channelPrompt = (
    process.env.CHANNEL_PROMPT ||
    "Канал про AI-технологии. Короткие посты (200–800 символов), только по теме, без воды, без юмора, без приветствий и кликбейта. Пиши по-русски, без markdown-разметки."
  ).trim();
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  const publicBaseUrl = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  const webPublishSecret = (process.env.WEB_PUBLISH_SECRET || "").trim();

  const redditClientId = (process.env.REDDIT_CLIENT_ID || "").trim();
  const redditClientSecret = (process.env.REDDIT_CLIENT_SECRET || "").trim();
  const redditUsername = (process.env.REDDIT_USERNAME || "").trim();
  const redditPassword = (process.env.REDDIT_PASSWORD || "").trim();
  const redditUserAgent = (process.env.REDDIT_USER_AGENT || `ai-chat/1.0 (by u/${redditUsername || "unknown"})`).trim();
  const redditSubreddits = (process.env.REDDIT_SUBREDDITS || "")
    .split(",")
    .map((value) => value.trim().replace(/^r\//, ""))
    .filter(Boolean);

  return {
    provider,
    supportsResearch: provider === "subq",
    apiKey,
    model,
    baseUrl,
    telegramToken,
    telegramSecret,
    telegramChannelIds,
    telegramChannelId,
    telegramAdminId,
    channelPrompt,
    cronSecret,
    publicBaseUrl,
    webPublishSecret,
    redditClientId,
    redditClientSecret,
    redditUsername,
    redditPassword,
    redditUserAgent,
    redditSubreddits,
  };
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

async function generateText(system, user) {
  const response = await fetch(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const data = await response.json();
  return (data.choices?.[0]?.message?.content || "").trim();
}

async function researchText(instructions, input) {
  const response = await fetch(`${config.baseUrl}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model,
      instructions,
      input,
      reasoning: { effort: "max" },
      tools: [{ type: "web_search_preview" }],
    }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(response));
  const data = await response.json();
  const messages = (data.output || []).filter((item) => item.type === "message");
  const text = (messages.at(-1)?.content || [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text)
    .join("")
    .trim();
  const searches = (data.output || []).filter((item) => item.type === "web_search_call").length;
  if (searches) console.log(`[research] веб-поисков: ${searches}`);
  return text;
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
  res.json({ provider: config.provider, model: config.model, canPublish: Boolean(config.webPublishSecret) });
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

const telegram = createTelegram({ config, generateText, researchText });

app.post("/telegram/webhook", telegram.webhook);
app.post("/api/telegram/setup", telegram.setup);
app.get("/api/telegram/info", telegram.info);
app.post("/api/cron/post", telegram.cronPost);

app.get("/api/targets", (_req, res) => {
  const targets = [];
  if (config.telegramToken) {
    config.telegramChannelIds.forEach((channelId, index) => {
      const label = channelId.startsWith("@") ? channelId : `канал ${index + 1}`;
      targets.push({ id: `telegram:${index}`, platform: "telegram", label: `Telegram · ${label}` });
    });
  }
  const redditConfigured =
    config.redditClientId && config.redditClientSecret && config.redditUsername && config.redditPassword;
  if (redditConfigured) {
    config.redditSubreddits.forEach((subreddit, index) => {
      targets.push({ id: `reddit:${index}`, platform: "reddit", label: `Reddit · r/${subreddit}` });
    });
  }
  res.json({ targets, canPublish: Boolean(config.webPublishSecret) });
});

app.post("/api/publish", async (req, res) => {
  if (!config.webPublishSecret) {
    return res.status(503).json({ error: "Публикация из веба не настроена (WEB_PUBLISH_SECRET)" });
  }
  const auth = req.get("Authorization") || "";
  if (!safeEqual(auth, `Bearer ${config.webPublishSecret}`)) {
    return res.status(401).json({ error: "Неверный пароль публикации" });
  }
  const topic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
  if (!topic) {
    return res.status(400).json({ error: "topic обязателен" });
  }
  const mode = req.body?.mode === "quick" ? "quick" : req.body?.mode === "deep" ? "deep" : "auto";
  const target = typeof req.body?.target === "string" ? req.body.target : "";
  const [platform, rawIndex] = target.split(":");
  const index = Number.parseInt(rawIndex, 10) || 0;
  const deps = { config, generateText, researchText };

  try {
    if (platform === "telegram") {
      const channelId = config.telegramChannelIds[index];
      if (!channelId) throw new Error("Telegram-канал не найден");
      const post = await generateChannelPost(deps, topic, mode, "telegram");
      await publishToChannel(config, post, channelId);
      return res.json({ ok: true, platform: "telegram", post });
    }
    if (platform === "reddit") {
      const subreddit = config.redditSubreddits[index];
      if (!subreddit) throw new Error("Reddit-сообщество не найдено");
      const post = await generateChannelPost(deps, topic, mode, "reddit");
      const { title, body } = splitRedditPost(post);
      const url = await postToReddit(config, subreddit, title, body);
      return res.json({ ok: true, platform: "reddit", title, post: body, url });
    }
    return res.status(400).json({ error: "Неизвестная цель публикации" });
  } catch (error) {
    console.error("[publish]", error.message);
    res.status(502).json({ error: error.message });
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
  console.log(`Провайдер: ${config.provider} · модель: ${config.model}`);
  console.log(`Telegram: ${config.telegramToken ? "подключён" : "не настроен"}`);
  console.log(`Публикация из веба: ${config.webPublishSecret ? "включена" : "выключена"}`);
});
