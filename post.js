export const MAX_MESSAGE_LENGTH = 4096;
export const MAX_TITLE_LENGTH = 300;

const TELEGRAM_PROMPT = `Ты — автор Telegram-канала. Пиши готовые посты: живой, полезный текст без воды, без юмора, без приветствий и кликбейта, строго по теме. Это обычный текст для Telegram, без markdown-разметки. Абзацы разделяй пустой строкой.`;

const REDDIT_PROMPT = `Ты — автор постов для Reddit. Первая строка ответа — заголовок поста (до 300 символов, без кавычек, без "#"), затем пустая строка и текст поста: факты, без воды, без юмора, строго по теме, обычным текстом без markdown.`;

/**
 * Генерирует пост для канала.
 * mode: "auto" (исследовать, если нужно) | "deep" (обязательно искать в вебе) | "quick" (без веб-поиска)
 * platform: "telegram" | "reddit"
 */
export async function generateChannelPost({ config, provider, generateText, researchText }, topic, mode = "auto", platform = "telegram") {
  const systemPrompt = platform === "reddit" ? REDDIT_PROMPT : TELEGRAM_PROMPT;
  const topicLine = topic || "придумай сам интересную тему в рамках канала";
  const style = `Стиль канала: ${config.channelPrompt}`;
  const quickPrompt = [style, `Тема: ${topicLine}`, "Напиши один готовый пост."].join("\n");

  if (mode === "quick") {
    const text = await generateText(provider, systemPrompt, quickPrompt);
    if (!text) throw new Error("Модель вернула пустой ответ");
    return text.slice(0, MAX_MESSAGE_LENGTH);
  }

  const instructions = `${systemPrompt}\n\n${style}`;
  const input = [
    `Тема: ${topicLine}`,
    mode === "deep"
      ? "Обязательно проверь актуальные факты в интернете перед написанием."
      : "Если для точности нужны свежие факты, найди их в интернете.",
    "Напиши один готовый пост.",
  ].join("\n");

  if (provider?.supportsResearch) {
    try {
      const text = await researchText(provider, instructions, input);
      if (text) return text.slice(0, MAX_MESSAGE_LENGTH);
    } catch (error) {
      console.error("[post] research failed, fallback to chat:", error.message);
    }
  }

  const text = await generateText(provider, systemPrompt, quickPrompt);
  if (!text) throw new Error("Модель вернула пустой ответ");
  return text.slice(0, MAX_MESSAGE_LENGTH);
}

/** Разбивает сгенерированный текст на заголовок и тело поста Reddit. */
export function splitRedditPost(text) {
  const lines = text.split("\n");
  const titleIndex = lines.findIndex((line) => line.trim());
  if (titleIndex === -1) return { title: "AI news", body: text };
  const title = lines[titleIndex].trim().replace(/^#+\s*/, "").slice(0, MAX_TITLE_LENGTH);
  const body = lines.slice(titleIndex + 1).join("\n").trim();
  return { title, body: body || text };
}
