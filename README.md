# `@tyaga-app/api-core`

Cloudflare Workers API, D1/SQLite-репозитории, синхронизация, Durable Objects (`RestTimerCoordinator`), Web Push и адаптер к верифицируемому Rattle sidecar.

Также экспортирует платформо-независимое ядро `handleApi` (`@tyaga-app/api-core/index`) для офлайн-режима Android (`sql.js`).

## Переменные окружения (конфигурация и секреты)
- `VERIFIER_MODE`: `off` (по умолчанию) | `shadow` | `primary-with-fallback`
- `RATTLE_VERIFIER_URL`: URL sidecar `tyaga-verified-core` (например, `http://127.0.0.1:8788`)
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` — опционально
- `VAPID_SUBJECT` — субъект Web Push VAPID

## Проверки
```bash
npm ci
npm run check:deps
npm run lint
npm run typecheck
npm run typecheck:tests
npm test
npm run build
```
