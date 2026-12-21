# AI Chat для Render

Текстовый чат с ИИ: веб-интерфейс + API-прокси. Провайдер, модель и API-ключ
задаются **только через переменные окружения** и никогда не попадают в браузер.
Ответы модели стримятся в чат.

## Переменные окружения

| Переменная      | Обязательно | Описание                                                                 |
| --------------- | ----------- | ------------------------------------------------------------------------ |
| `AI_PROVIDER`   | нет         | `openai` (по умолчанию), `openrouter`, `groq`, `deepseek`, `together`, `mistral`, `ollama`, `anthropic`, `custom` |
| `AI_MODEL`      | да          | Идентификатор модели у провайдера, например `gpt-4o-mini` или `claude-sonnet-4-5` |
| `AI_API_KEY`    | да\*        | API-ключ провайдера (\*не нужен для `ollama`)                             |
| `AI_BASE_URL`   | нет         | Переопределить базовый URL (обязателен для `custom`)                      |
| `AI_MAX_TOKENS` | нет         | Лимит токенов ответа, по умолчанию 1024 (используется для Anthropic)      |
| `PORT`          | нет         | Порт сервера; Render задаёт автоматически                                 |

Для большинства провайдеров используется OpenAI-совместимый протокол
(`/chat/completions`), для Anthropic — нативный API (`/v1/messages`).

## Локальный запуск

```bash
npm install
```

Задайте переменные окружения и запустите сервер. PowerShell:

```powershell
$env:AI_PROVIDER="openai"; $env:AI_MODEL="gpt-4o-mini"; $env:AI_API_KEY="sk-..."
npm start
```

Или через `.env` (Node 20.6+):

```bash
cp .env.example .env   # заполните значения
node --env-file=.env server.js
```

Откройте http://localhost:3000

## Деплой на Render

1. Запушьте репозиторий на GitHub/GitLab.
2. В Render: **New → Blueprint** и укажите репозиторий — Render прочитает `render.yaml`.
   (Либо **New → Web Service** вручную: build `npm install`, start `npm start`.)
3. При первом деплое Render спросит значения переменных окружения
   (`AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, при необходимости `AI_BASE_URL`).
4. Готово: сервис доступен по HTTPS-адресу, health-check — `/healthz`.

`render.yaml` создаёт web-сервис на бесплатном плане. На free-плане Render
«засыпает» после простоя и первый запрос после этого может занять ~30–60 секунд.

## API

### `GET /api/config`

```json
{ "provider": "openai", "model": "gpt-4o-mini" }
```

### `POST /api/chat`

```json
{ "messages": [{ "role": "user", "content": "Привет!" }] }
```

Ответ — поток Server-Sent Events:

```
data: {"delta":"При"}
data: {"delta":"вет!"}
data: {"done":true}
```

При ошибке до начала стрима возвращается JSON `{ "error": "..." }` со статусом 400/502,
во время стрима — событие `data: {"error":"..."}`.

### `GET /healthz`

`{ "ok": true }` — используется Render для health-check.

## Структура

```
server.js          # Express-сервер, прокси к провайдеру, стриминг
public/            # UI чата (HTML/CSS/JS)
render.yaml        # Blueprint для Render
.env.example       # пример переменных окружения
```

> API-ключ хранится только на сервере. Не коммитьте `.env` в репозиторий.
