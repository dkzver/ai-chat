# AI Chat на SubQ для Render

Текстовый чат с моделью **SubQ Savant**. Веб-интерфейс + API-прокси: ключ SubQ
хранится только на сервере и никогда не попадает в браузер, ответы модели стримятся
в чат.

Сервис работает только с SubQ API:

- API-ключ и лимиты: https://console.subq.ai
- Документация: https://docs.subq.ai
- Базовый URL: `https://api.subq.ai/v1`
- Модель по умолчанию: `subq-savant-1.4`

## Переменные окружения

Можно включить несколько провайдеров одновременно: каждый активируется своим API-ключом,
а в интерфейсе появляется выбор модели. `AI_PROVIDER` задаёт провайдера по умолчанию.

| Переменная      | Обязательно | Описание                                                        |
| --------------- | ----------- | --------------------------------------------------------------- |
| `AI_PROVIDER`   | нет         | Провайдер по умолчанию: `subq`, `openrouter` или `nvidia`        |
| `SUBQ_API_KEY`  | для `subq`  | API-ключ из https://console.subq.ai/api-keys                    |
| `SUBQ_API_KEY_2…5` | нет      | Дополнительные аккаунты SubQ (в селекторе: `subq-2`…`subq-5`)   |
| `OPENROUTER_API_KEY` | для `openrouter` | API-ключ из https://openrouter.ai/keys                   |
| `NVIDIA_API_KEY`| для `nvidia`| API-ключ из https://build.nvidia.com                             |
| `AI_MODEL`      | нет         | Модель: по умолчанию `subq-savant-1.4`, `nvidia/nemotron-3.5-lightning` (OpenRouter) или `nvidia/nemotron-3.5-lightning-30b-a3b` (NVIDIA) |
| `AI_BASE_URL`   | нет         | Переопределить базовый URL, по умолчанию `https://api.subq.ai/v1` или `https://integrate.api.nvidia.com/v1` |
| `PORT`          | нет         | Порт сервера; Render задаёт автоматически                        |

В селекторе моделей OpenRouter дополнительно показываются бесплатные модели из его
каталога (список обновляется раз в час).

## Локальный запуск

```bash
npm install
```

Задайте ключ и запустите сервер. PowerShell:

```powershell
$env:SUBQ_API_KEY="ваш-ключ"
npm start
```

Или через `.env` (Node 20.6+):

```bash
cp .env.example .env   # впишите SUBQ_API_KEY
node --env-file=.env server.js
```

Откройте http://localhost:3002

### Windows: `start.bat` / `stop.bat`

- `start.bat` — запускает сервер в фоне: PID пишется в `server.pid`, логи в `server.log` и `server.err.log`; если рядом есть `.env`, он подхватится автоматически.
- `stop.bat` — останавливает сервер по PID (или по процессу, занявшему порт 3002).

## Деплой на Render

1. Запушьте репозиторий на GitHub/GitLab.
2. В Render: **New → Blueprint** и укажите репозиторий — Render прочитает `render.yaml`.
   (Либо **New → Web Service** вручную: build `npm install`, start `npm start`.)
3. При первом деплое Render спросит `SUBQ_API_KEY` (и опционально `AI_MODEL`).
4. Готово: сервис доступен по HTTPS-адресу, health-check — `/healthz`.

`render.yaml` создаёт web-сервис на бесплатном плане. На free-плане Render
«засыпает» после простоя и первый запрос после этого может занять ~30–60 секунд.

## Telegram-канал

Бот ведёт канал: вы присылаете тему в личку боту, SubQ пишет короткий пост и публикует его в канале. Для проверки фактов используется Responses API SubQ со встроенным веб-поиском (`web_search_preview`) — модель ищет в интернете только когда это нужно.

### Настройка

1. Создайте бота у [@BotFather](https://t.me/BotFather) (`/newbot`) и получите токен.
2. Добавьте бота **администратором** в канал с правом публикации сообщений.
3. Заполните переменные: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` (случайная строка), `TELEGRAM_CHANNEL_ID` (`@username` или `-100...`), `TELEGRAM_ADMIN_ID` (ваш Telegram ID), `CRON_SECRET`, `PUBLIC_BASE_URL`.
4. После деплоя установите webhook:

```bash
curl -X POST https://<ваш-сервис>.onrender.com/api/telegram/setup \
  -H "Authorization: Bearer $CRON_SECRET"
```

Проверить статус: `GET /api/telegram/info` с тем же заголовком.

### Команды бота

- обычный текст или `/post <тема>` — SubQ пишет пост и публикует его в канал (при необходимости с веб-поиском);
- `/deep <тема>` — обязательно провести исследование в интернете;
- `/quick <тема>` — быстро, без веб-поиска;
- `/id` — показать ваш Telegram ID;
- `/help` — справка.

Только `TELEGRAM_ADMIN_ID` может управлять ботом.

### Автопостинг по расписанию

`POST /api/cron/post` с заголовком `Authorization: Bearer <CRON_SECRET>` генерирует и публикует пост на свободную тему. Его можно дёргать внешним cron (cron-job.org, GitHub Actions). Пример для GitHub Actions:

```yaml
on:
  schedule:
    - cron: "0 */6 * * *"
jobs:
  post:
    runs-on: ubuntu-latest
    steps:
      - run: >
          curl -fsS -X POST https://<ваш-сервис>.onrender.com/api/cron/post
          -H "Authorization: Bearer ${{ secrets.CRON_SECRET }}"
```

На free-плане Render сервис засыпает без трафика, поэтому первый запрос после простоя может занять ~30–60 секунд.

### Публикация из веб-чата

На странице чата есть галочка **Публиковать**: текст считается темой поста, а не сообщением чата.
Выберите площадку и введите пароль (`WEB_PUBLISH_SECRET`):

- **Telegram** — каждый канал из `TELEGRAM_CHANNEL_ID` (через запятую) появляется в списке;
- **Reddit** — сообщества из `REDDIT_SUBREDDITS`. Нужно OAuth-приложение типа *script*
  (https://www.reddit.com/prefs/apps) и логин/пароль аккаунта. Reddit ограничивает новых
  пользователей и может блокировать запросы с серверных IP, тогда публикация из браузера
  на reddit.com надёжнее.

Создать своё сообщество («канал») на Reddit можно на reddit.com → **Create Community**,
если аккаунту хватает кармы и возраста.

## API

### `GET /api/config`

```json
{ "provider": "subq", "model": "subq-savant-1.4" }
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
server.js          # Express-сервер: прокси к SubQ API, стриминг
public/            # UI чата (HTML/CSS/JS)
render.yaml        # Blueprint для Render
.env.example       # пример переменных окружения
```

> Ключ SubQ хранится только на сервере. Не коммитьте `.env` в репозиторий.
