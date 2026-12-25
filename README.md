# `@tyaga-app/api-core`

Cloudflare Workers API, D1/SQLite-репозитории, синхронизация, Durable Objects (`RestTimerCoordinator`), Web Push и опциональный shadow-наблюдатель для Rust wire-v1 sidecar (`tyaga-verified-core`).

Авторитетным верификатором остаётся TypeScript `BiomechanicalVerifier` из `@tyaga-app/core`. Sidecar используется только для необязательного сравнения ограниченной wire-v1 проекции (3 угла, 1 пара антагонистов `elbow_flexion`/`elbow_extension`, 1 мышца) через `ExecutionContext.waitUntil`; это не покрывает все 15 инвариантов и не является формальным доказательством.

Также экспортирует платформо-независимое ядро `handleApi` (`@tyaga-app/api-core/index`) для офлайн-режима Android (`sql.js`).

## Переменные окружения (конфигурация и секреты)
- `VERIFIER_MODE`: `off` (по умолчанию) | `shadow` (любые другие значения, включая удалённый `primary-with-fallback`, переводятся в `off`)
- `VERIFIER_URL`: URL sidecar `tyaga-verified-core` (например, `http://127.0.0.1:8788`)
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` — опционально
- `VAPID_SUBJECT` — субъект Web Push VAPID

> В `tyaga-dev/docker-compose.yml` переменные `APP_ENV`, `VERIFIER_MODE` и `VERIFIER_URL` явно пробрасываются в `wrangler dev` через `--var`, поскольку Wrangler v4 не передаёт `process.env` контейнера в bindings Worker по умолчанию.

## Точки входа и контракт
- `server/cloud.ts` — production Worker (`wrangler.production.jsonc`), пробрасывает `ExecutionContext` в `handleApi`.
- `server/local.ts` — локальный dev Worker (`wrangler.jsonc`), пробрасывает `ExecutionContext` в `worker.fetch`.
- `server/index.ts` — платформо-независимый `handleApi` (прямые вызовы без `ExecutionContext` пропускают shadow-планирование).
- `server/verifier.ts` — `VerifierClient`, `toVerifyPayload`, `parseVerifyResult` (экспорт `@tyaga-app/api-core/verifier`), заголовок `X-Verifier-Binary-Sha256`, engine `rust-v1`.
- [openapi.yaml](openapi.yaml) — описание HTTP-контракта API.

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

Локально `@tyaga-app/core` подключён через `file:../tyaga-core`; CI в `tyaga-gym/.github` делает checkout `tyaga-gym/tyaga-core` рядом (для приватных репо задайте org-секрет `ORG_READ_TOKEN`).

## Лицензия
Распространяется по **MIT + NO CLAUDE License (`MITNC-1.0`)** — см. [`LICENSE`](LICENSE).
