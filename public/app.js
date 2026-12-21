const messagesEl = document.getElementById("messages");
const formEl = document.getElementById("form");
const inputEl = document.getElementById("input");
const sendEl = document.getElementById("send");
const clearEl = document.getElementById("clear");
const badgeEl = document.getElementById("model-badge");
const providerSelect = document.getElementById("provider-select");
const publishMode = document.getElementById("publish-mode");
const publishToggle = document.getElementById("publish-toggle");
const publishOptions = document.getElementById("publish-options");
const publishTarget = document.getElementById("publish-target");
const publishSecret = document.getElementById("publish-secret");

const history = [];
let busy = false;

function addProviderOption(providerId, model, defaultModel, parent = providerSelect) {
  const option = document.createElement("option");
  option.value = `${providerId}|${model}`;
  option.textContent = `${providerId} · ${model}${model === defaultModel ? " (по умолчанию)" : ""}`;
  parent.appendChild(option);
}

function selectedModel() {
  const [provider, ...rest] = (providerSelect.value || "").split("|");
  return { provider, model: rest.join("|") };
}

fetch("/api/config")
  .then((response) => (response.ok ? response.json() : null))
  .then((config) => {
    if (!config) return;
    const providers = config.providers || [];
    for (const provider of providers) {
      const models = provider.models?.length ? provider.models : [provider.model];
      if (models.length === 1) {
        addProviderOption(provider.id, models[0], provider.model);
      } else {
        const group = document.createElement("optgroup");
        group.label = `${provider.id} (бесплатные модели — с пометкой)`;
        for (const model of models) addProviderOption(provider.id, model, provider.model, group);
        providerSelect.appendChild(group);
      }
    }
    const saved = localStorage.getItem("modelSelection");
    const values = [...providerSelect.querySelectorAll("option")].map((option) => option.value);
    if (saved && values.includes(saved)) providerSelect.value = saved;
    providerSelect.hidden = values.length < 2;
    updateBadge();

    if (config.canPublish) {
      fetch("/api/targets")
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (!data || !data.canPublish || !data.targets?.length) return;
          for (const target of data.targets) {
            const option = document.createElement("option");
            option.value = target.id;
            option.textContent = target.label;
            publishTarget.appendChild(option);
          }
          publishMode.hidden = false;
        })
        .catch(() => {});
    }
  })
  .catch(() => {});

function updateBadge() {
  const option = providerSelect.selectedOptions[0];
  if (!option) return;
  badgeEl.textContent = option.textContent;
  badgeEl.hidden = false;
}

providerSelect.addEventListener("change", () => {
  localStorage.setItem("modelSelection", providerSelect.value);
  updateBadge();
});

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
      body: JSON.stringify({ messages: history, ...selectedModel() }),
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

async function publishPost(text) {
  const secret = publishSecret.value.trim();
  if (!secret) {
    publishSecret.focus();
    return;
  }

  const targetLabel = publishTarget.selectedOptions[0]?.textContent || publishTarget.value;
  addMessage("user", `${text}\n\n→ ${targetLabel}`);
  const bubble = addMessage("assistant", "");
  bubble.classList.add("msg__bubble--pending");
  setBusy(true);

  try {
    const response = await fetch("/api/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ topic: text, target: publishTarget.value, ...selectedModel() }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);

    const lines = [`Опубликовано (${data.platform === "reddit" ? "Reddit" : "Telegram"}).`];
    if (data.title) lines.push("", data.title);
    if (data.post) lines.push("", data.post);
    if (data.url) lines.push("", data.url);
    bubble.textContent = lines.join("\n");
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
  if (publishToggle.checked) {
    publishPost(text);
  } else {
    sendMessage(text);
  }
});

publishToggle.addEventListener("change", () => {
  publishOptions.hidden = !publishToggle.checked;
  if (publishToggle.checked) (publishSecret.value ? publishTarget : publishSecret).focus();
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
