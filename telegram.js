import { timingSafeEqual } from "node:crypto";

const SYSTEM_PROMPT = `Ты — автор Telegram-канала. Пиши готовые посты: живой, полезный текст без воды, без юмора, без приветствий и кликбейта, строго по теме. Это обычный текст для Telegram, без markdown-разметки. Абзацы разделяй пустой строкой.`;

const MAX_MESSAGE_LENGTH = 4096;

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function createTelegram({ config, generateText, researchText }) {
  const isAdmin = (userId) => Boolean(config.telegramAdminId) && String(userId) === config.telegramAdminId;

  async function tg(method, payload = {}) {
    if (!config.telegramToken) throw new Error("TELEGRAM_BOT_TOKEN не задан");
    const response = await fetch(`https://api.telegram.org/bot${config.telegramToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || `HTTP ${response.status}`}`);
    return data.result;
  }

  async function generatePost(topic, mode = "auto") {
    const topicLine = topic || "придумай сам интересную тему в рамках канала";
    const style = `Стиль канала: ${config.channelPrompt}`;
    const quickPrompt = [style, `Тема: ${topicLine}`, "Напиши один готовый короткий пост."].join("\n");

    if (mode === "quick") {
      const text = await generateText(SYSTEM_PROMPT, quickPrompt);
      if (!text) throw new Error("SubQ вернул пустой ответ");
      return text.slice(0, MAX_MESSAGE_LENGTH);
    }

    const instructions = `${SYSTEM_PROMPT}\n\n${style}`;
    const input = [
      `Тема: ${topicLine}`,
      mode === "deep"
        ? "Обязательно проверь актуальные факты в интернете перед написанием."
        : "Если для точности нужны свежие факты, найди их в интернете.",
      "Напиши один готовый короткий пост.",
    ].join("\n");

    try {
      const text = await researchText(instructions, input);
      if (text) return text.slice(0, MAX_MESSAGE_LENGTH);
    } catch (error) {
      console.error("[telegram] research failed, fallback to chat:", error.message);
    }

    const text = await generateText(SYSTEM_PROMPT, quickPrompt);
    if (!text) throw new Error("SubQ вернул пустой ответ");
    return text.slice(0, MAX_MESSAGE_LENGTH);
  }

  async function publish(text) {
    if (!config.telegramChannelId) throw new Error("TELEGRAM_CHANNEL_ID не задан");
    return tg("sendMessage", { chat_id: config.telegramChannelId, text, disable_web_page_preview: true });
  }

  async function writeAndPublish(chatId, topic, mode) {
    const statusText = mode === "quick" ? "SubQ пишет пост…" : "SubQ исследует тему и пишет пост…";
    const status = await tg("sendMessage", { chat_id: chatId, text: statusText });
    try {
      const post = await generatePost(topic, mode);
      await publish(post);
      await tg("editMessageText", {
        chat_id: chatId,
        message_id: status.message_id,
        text: `Опубликовано в канале:\n\n${post}`,
      });
    } catch (error) {
      await tg("editMessageText", {
        chat_id: chatId,
        message_id: status.message_id,
        text: `Ошибка: ${error.message}`,
      }).catch(() => {});
    }
  }

  async function handleMessage(message) {
    if (message.chat.type !== "private") return;

    const chatId = message.chat.id;
    const userId = message.from?.id;
    const text = message.text.trim();
    const [rawCommand, ...rest] = text.split(/\s+/);
    const command = rawCommand.split("@")[0].toLowerCase();
    const topic = rest.join(" ").trim();

    if (command === "/start" || command === "/id") {
      const lines = [`Ваш Telegram ID: ${userId}`];
      lines.push(
        isAdmin(userId)
          ? "Вы администратор бота. Просто отправьте тему поста или используйте /help."
          : "Передайте этот ID администратору сервиса (TELEGRAM_ADMIN_ID).",
      );
      await tg("sendMessage", { chat_id: chatId, text: lines.join("\n") });
      return;
    }

    if (!isAdmin(userId)) {
      await tg("sendMessage", { chat_id: chatId, text: "Нет доступа." });
      return;
    }

    if (command === "/help") {
      await tg("sendMessage", {
        chat_id: chatId,
        text: [
          "Отправьте тему обычным текстом — SubQ напишет пост и опубликует его в канал.",
          "/post <тема> — то же самое",
          "/deep <тема> — обязательно провести исследование в интернете",
          "/quick <тема> — быстро, без веб-поиска",
          "/id — показать мой Telegram ID",
        ].join("\n"),
      });
      return;
    }

    if (command === "/post" || command === "/deep" || command === "/quick") {
      const mode = command === "/deep" ? "deep" : command === "/quick" ? "quick" : "auto";
      return writeAndPublish(chatId, topic, mode);
    }

    return writeAndPublish(chatId, text, "auto");
  }

  async function handleUpdate(update) {
    if (update.message?.text) return handleMessage(update.message);
    if (update.my_chat_member && config.telegramAdminId) {
      const chat = update.my_chat_member.chat;
      if (chat.type === "channel") {
        await tg("sendMessage", {
          chat_id: config.telegramAdminId,
          text: `Бот добавлен в канал «${chat.title}».\nID канала: ${chat.id}\nУкажите его в TELEGRAM_CHANNEL_ID.`,
        }).catch(() => {});
      }
    }
  }

  function webhook(req, res) {
    const secret = req.get("X-Telegram-Bot-Api-Secret-Token") || "";
    if (!config.telegramSecret || !safeEqual(secret, config.telegramSecret)) {
      return res.status(403).json({ error: "forbidden" });
    }
    res.json({ ok: true });
    handleUpdate(req.body).catch((error) => console.error("[telegram]", error.message));
  }

  async function cronPost(req, res) {
    const auth = req.get("Authorization") || "";
    if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const post = await generatePost("", "auto");
      await publish(post);
      res.json({ ok: true, posted: post });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  }

  async function setup(req, res) {
    const auth = req.get("Authorization") || "";
    if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    if (!config.telegramToken || !config.telegramSecret || !config.publicBaseUrl) {
      return res.status(400).json({ error: "Нужны TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET и PUBLIC_BASE_URL" });
    }
    try {
      const me = await tg("getMe");
      const result = await tg("setWebhook", {
        url: `${config.publicBaseUrl}/telegram/webhook`,
        secret_token: config.telegramSecret,
        allowed_updates: ["message", "my_chat_member"],
      });
      res.json({ ok: true, bot: me.username, webhook: result.description || result });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  }

  async function info(req, res) {
    const auth = req.get("Authorization") || "";
    if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) {
      return res.status(401).json({ error: "unauthorized" });
    }
    try {
      const me = await tg("getMe");
      const webhook = await tg("getWebhookInfo");
      res.json({
        bot: me.username,
        webhook: {
          url: webhook.url,
          pendingUpdates: webhook.pending_update_count,
          lastError: webhook.last_error_message || null,
        },
        channelId: config.telegramChannelId || null,
        adminId: config.telegramAdminId || null,
      });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  }

  return { webhook, cronPost, setup, info };
}
