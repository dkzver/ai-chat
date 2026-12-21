const messagesEl = document.getElementById("messages");
const formEl = document.getElementById("form");
const inputEl = document.getElementById("input");
const sendEl = document.getElementById("send");
const clearEl = document.getElementById("clear");
const badgeEl = document.getElementById("model-badge");

const history = [];
let busy = false;

fetch("/api/config")
  .then((response) => (response.ok ? response.json() : null))
  .then((config) => {
    if (!config) return;
    badgeEl.textContent = `${config.provider} · ${config.model}`;
    badgeEl.hidden = false;
  })
  .catch(() => {});

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function showEmptyState() {
  const empty = document.createElement("div");
  empty.className = "empty";
  empty.id = "empty";
  const text = document.createElement("p");
  text.textContent = "Напишите сообщение, чтобы начать диалог.";
  empty.appendChild(text);
  messagesEl.appendChild(empty);
}

function addMessage(role, text) {
  document.getElementById("empty")?.remove();
  const wrapper = document.createElement("div");
  wrapper.className = `msg msg--${role}`;
  const bubble = document.createElement("div");
  bubble.className = "msg__bubble";
  bubble.textContent = text;
  wrapper.appendChild(bubble);
  messagesEl.appendChild(wrapper);
  scrollToBottom();
  return bubble;
}

function setBusy(value) {
  busy = value;
  sendEl.disabled = value;
  inputEl.disabled = value;
  sendEl.textContent = value ? "…" : "Отправить";
  if (!value) inputEl.focus();
}

async function readStream(body, onPayload) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);

      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          continue;
        }
        onPayload(payload);
      }
    }
  }
}

async function sendMessage(text) {
  history.push({ role: "user", content: text });
  addMessage("user", text);

  const bubble = addMessage("assistant", "");
  bubble.classList.add("msg__bubble--pending");
  setBusy(true);

  let reply = "";
  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history }),
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${response.status}`);
    }

    await readStream(response.body, (payload) => {
      if (payload.error) throw new Error(payload.error);
      if (payload.delta) {
        reply += payload.delta;
        bubble.textContent = reply;
        scrollToBottom();
      }
    });

    if (reply) {
      history.push({ role: "assistant", content: reply });
    } else {
      bubble.textContent = "(пустой ответ)";
    }
  } catch (error) {
    bubble.classList.add("msg__bubble--error");
    bubble.textContent = `Ошибка: ${error.message}`;
  } finally {
    bubble.classList.remove("msg__bubble--pending");
    setBusy(false);
  }
}

formEl.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = inputEl.value.trim();
  if (!text || busy) return;
  inputEl.value = "";
  inputEl.style.height = "auto";
  sendMessage(text);
});

inputEl.addEventListener("input", () => {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 160)}px`;
});

inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    formEl.requestSubmit();
  }
});

clearEl.addEventListener("click", () => {
  if (busy) return;
  history.length = 0;
  messagesEl.textContent = "";
  showEmptyState();
  inputEl.focus();
});

inputEl.focus();
