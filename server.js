import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTelegram, publishToChannel, safeEqual } from "./telegram.js";
import { generateChannelPost, splitRedditPost } from "./post.js";
import { postToReddit } from "./reddit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Провайдеры LLM. Каждый включается своим API-ключом:
 * - subq       SUBQ_API_KEY       https://console.subq.ai  (есть веб-поиск для исследований)
 * - openrouter OPENROUTER_API_KEY https://openrouter.ai/keys
 * - nvidia     NVIDIA_API_KEY     https://build.nvidia.com
 */
const PROVIDERS = {
  subq: { baseUrl: "https://api.subq.ai/v1", keyEnv: "SUBQ_API_KEY", defaultModel: "subq-savant-1.4" },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    defaultModel: "nvidia/nemotron-3.5-lightning",
  },
  nvidia: {
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keyEnv: "NVIDIA_API_KEY",
    defaultModel: "nvidia/nemotron-3.5-lightning-30b-a3b",
  },
};

const ROLES = new Set(["user", "assistant", "system"]);
const MAX_MESSAGES = 100;
const MAX_CHARS_PER_MESSAGE = 32_000;
const MAX_TOTAL_CHARS = 200_000;

function loadProviders() {
  const requested = (process.env.AI_PROVIDER || "").trim().toLowerCase();
  const globalModel = (process.env.AI_MODEL || "").trim();
  const globalBaseUrl = (process.env.AI_BASE_URL || "").trim().replace(/\/+$/, "");
  const globalMaxTokens = Number.parseInt(process.env.AI_MAX_TOKENS || "", 10);

  // Список провайдеров: SubQ (основной + дополнительные аккаунты) и OpenRouter/NVIDIA.
  const entries = [];
  const subqKey = (process.env.SUBQ_API_KEY || "").trim();
  if (subqKey) entries.push({ id: "subq", envPrefix: "SUBQ", apiKey: subqKey, preset: PROVIDERS.subq });
  for (let n = 2; n <= 5; n++) {
    const extraKey = (process.env[`SUBQ_API_KEY_${n}`] || "").trim();
    if (extraKey) entries.push({ id: `subq-${n}`, envPrefix: `SUBQ${n}`, apiKey: extraKey, preset: PROVIDERS.subq });
  }
  for (const id of ["openrouter", "nvidia"]) {
    const preset = PROVIDERS[id];
    const apiKey = (process.env[preset.keyEnv] || "").trim();
    if (apiKey) entries.push({ id, envPrefix: id.toUpperCase(), apiKey, preset });
  }

  const providers = {};
  let firstId = "";
  for (const { id, envPrefix, apiKey, preset } of entries) {
    const isDefault = requested ? requested === id : !firstId;
    if (!firstId) firstId = id;
    const model =
      (process.env[`${envPrefix}_MODEL`] || "").trim() ||
      (isDefault ? globalModel : "") ||
      preset.defaultModel;
    const baseUrl =
      (process.env[`${envPrefix}_BASE_URL`] || "").trim().replace(/\/+$/, "") ||
      (isDefault ? globalBaseUrl : "") ||
      preset.baseUrl;
    const providerMaxTokens = Number.parseInt(process.env[`${envPrefix}_MAX_TOKENS`] || "", 10);
    const maxTokens = [providerMaxTokens, isDefault ? globalMaxTokens : NaN]
      .find((value) => Number.isFinite(value) && value > 0) ||
      (id === "subq" || id.startsWith("subq-") ? 0 : 8192);

    providers[id] = {
      id,
      apiKey,
      model,
      baseUrl,
      maxTokens,
      supportsResearch: id === "subq" || id.startsWith("subq-") || id === "openrouter",
    };
  }

  const ids = Object.keys(providers);
  if (ids.length === 0) {
    throw new Error(
      "Не задан ни один API-ключ: нужен SUBQ_API_KEY, SUBQ_API_KEY_2, OPENROUTER_API_KEY или NVIDIA_API_KEY",
    );
  }
  const defaultProvider = requested && providers[requested] ? requested : firstId;
  return { providers, defaultProvider };
}

function getProvider(config, id) {
  const provider = config.providers[id || config.defaultProvider];
  if (!provider) throw new Error(`Провайдер "${id}" не настроен`);
  return provider;
}

const modelsCache = new Map();
const MODELS_TTL_MS = 60 * 60 * 1000;

/** Список моделей провайдера: настроенная модель + бесплатные модели из каталога (кэш на час). */
async function availableModelsFor(provider) {
  const cached = modelsCache.get(provider.id);
  if (cached && Date.now() < cached.expiresAt) return cached.models;

  let models = [provider.model];
  try {
    const response = await fetch(`${provider.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${provider.apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const data = await response.json();
      const free = (data.data || [])
        .filter((item) => Number(item.pricing?.prompt) === 0 && Number(item.pricing?.completion) === 0)
        .filter((item) => {
          const outputs = item.architecture?.output_modalities;
          return !outputs || (outputs.includes("text") && !outputs.includes("audio"));
        })
        .map((item) => item.id);
      models = [...new Set([provider.model, ...free])];
    }
  } catch (error) {
    console.error(`[models] ${provider.id}:`, error.message);
  }
  modelsCache.set(provider.id, { expiresAt: Date.now() + MODELS_TTL_MS, models });
  return models;
}

async function resolveProvider(config, id, model) {
  const provider = getProvider(config, id);
  const requested = typeof model === "string" ? model.trim() : "";
  if (!requested || requested === provider.model) return provider;

  const allowed = provider.id === "openrouter" ? await availableModelsFor(provider) : [provider.model];
  if (!allowed.includes(requested)) {
    throw new Error(`Модель "${requested}" недоступна для ${provider.id}`);
  }
  return { ...provider, model: requested };
}

function loadConfig() {
  const { providers, defaultProvider } = loadProviders();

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
    providers,
    defaultProvider,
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

async function readErrorMessage(provider, response) {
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
  return `API ${provider.id} ответил ${response.status}${detail ? `: ${detail}` : ""}`;
}

async function generateText(provider, system, user) {
  const payload = {
    model: provider.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (provider.maxTokens) payload.max_tokens = provider.maxTokens;

  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readErrorMessage(provider, response));
  const data = await response.json();
  return (data.choices?.[0]?.message?.content || "").trim();
}

async function researchText(provider, instructions, input) {
  if (provider.id === "openrouter") {
    const payload = {
      model: provider.model,
      messages: [
        { role: "system", content: instructions },
        { role: "user", content: input },
      ],
      plugins: [
        {
          id: "web",
          max_results: 5,
          search_prompt: "Результаты веб-поиска ниже. Используй факты из них, не вставляй markdown-разметку и ссылки.",
        },
      ],
    };
    if (provider.maxTokens) payload.max_tokens = provider.maxTokens;

    const response = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(await readErrorMessage(provider, response));
    const data = await response.json();
    return (data.choices?.[0]?.message?.content || "").trim();
  }

  if (!provider.supportsResearch) {
    throw new Error(`Веб-поиск недоступен для провайдера ${provider.id}`);
  }
  const response = await fetch(`${provider.baseUrl}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model: provider.model,
      instructions,
      input,
      reasoning: { effort: "max" },
      tools: [{ type: "web_search_preview" }],
    }),
  });
  if (!response.ok) throw new Error(await readErrorMessage(provider, response));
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

async function openChatStream(provider, messages) {
  const payload = { model: provider.model, messages, stream: true };
  if (provider.maxTokens) payload.max_tokens = provider.maxTokens;

  const response = await fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await readErrorMessage(provider, response));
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

    if (event.error) throw new Error(event.error.message || "Ошибка API провайдера");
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

app.get("/api/config", async (_req, res) => {
  const providers = await Promise.all(
    Object.values(config.providers).map(async (provider) => ({
      id: provider.id,
      model: provider.model,
      models: provider.id === "openrouter" ? await availableModelsFor(provider) : [provider.model],
      supportsResearch: provider.supportsResearch,
    })),
  );
  res.json({
    providers,
    defaultProvider: config.defaultProvider,
    canPublish: Boolean(config.webPublishSecret),
  });
});

app.post("/api/chat", async (req, res) => {
  const messages = normalizeMessages(req.body?.messages);
  if (!messages) {
    return res.status(400).json({
      error: "messages: ожидается непустой массив { role, content } (роли: user, assistant, system)",
    });
  }

  let provider;
  try {
    provider = await resolveProvider(config, req.body?.provider, req.body?.model);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  let upstream;
  try {
    upstream = await openChatStream(provider, messages);
  } catch (error) {
    console.error(`[chat] Ошибка ${provider.id}:`, error.message);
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

  let provider;
  try {
    provider = await resolveProvider(config, req.body?.provider, req.body?.model);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const deps = { config, provider, generateText, researchText };

  try {
    if (platform === "telegram") {
      const channelId = config.telegramChannelIds[index];
      if (!channelId) throw new Error("Telegram-канал не найден");
      const post = await generateChannelPost(deps, topic, mode, "telegram");
      await publishToChannel(config, post, channelId);
      return res.json({ ok: true, platform: "telegram", provider: provider.id, post });
    }
    if (platform === "reddit") {
      const subreddit = config.redditSubreddits[index];
      if (!subreddit) throw new Error("Reddit-сообщество не найдено");
      const post = await generateChannelPost(deps, topic, mode, "reddit");
      const { title, body } = splitRedditPost(post);
      const url = await postToReddit(config, subreddit, title, body);
      return res.json({ ok: true, platform: "reddit", provider: provider.id, title, post: body, url });
    }
    return res.status(400).json({ error: "Неизвестная цель публикации" });
  } catch (error) {
    console.error("[publish]", error.message);
    res.status(502).json({ error: error.message });
  }
});

app.post("/api/research", async (req, res) => {
  if (!config.webPublishSecret) {
    return res.status(503).json({ error: "Не настроено (WEB_PUBLISH_SECRET)" });
  }
  const auth = req.get("Authorization") || "";
  if (!safeEqual(auth, `Bearer ${config.webPublishSecret}`)) {
    return res.status(401).json({ error: "Неверный пароль" });
  }
  const topic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
  if (!topic) {
    return res.status(400).json({ error: "topic обязателен" });
  }
  let provider;
  try {
    provider = await resolveProvider(config, req.body?.provider, req.body?.model);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    const text = await researchText(
      provider,
      "Ты аналитик. Исследуй тему, используя веб-поиск, если он доступен. Отвечай кратко и по делу, без markdown.",
      `Тема: ${topic}. Найди актуальные факты и кратко перечисли ключевое.`,
    );
    res.json({ ok: true, provider: provider.id, text });
  } catch (error) {
    console.error("[research]", error.message);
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
  const models = Object.values(config.providers)
    .map((provider) => `${provider.id}: ${provider.model}`)
    .join(", ");
  console.log(`AI Chat запущен: http://localhost:${port}`);
  console.log(`Провайдеры: ${models} (по умолчанию: ${config.defaultProvider})`);
  console.log(`Telegram: ${config.telegramToken ? "подключён" : "не настроен"}`);
  console.log(`Публикация из веба: ${config.webPublishSecret ? "включена" : "выключена"}`);
});
