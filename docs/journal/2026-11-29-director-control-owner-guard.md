# 29.11.2026 — Директор через Шабнам, этап 6: защищённая учётка владельца

**Решение владельца:** учётку владельца никто, включая директора и через Шабнам, не может отключить, удалить, снять права, сменить телефон-логин или сбросить 2FA. Только сам владелец.

**Сделано:**
- `Agent.isOwner Boolean @default(false)` + миграция `20261129210000_agent_is_owner`. Ставится только скриптом `apps/api/scripts/mark-owner-account.ts` (пробный прогон по умолчанию, `--apply`, номер в выводе маскируется, запись в AuditLog). Через форму/API флаг не ставится (zod-схемы его не знают).
- `lib/staffAdmin.ts::forbiddenProtectedTarget` + `PROTECTED_OWNER_ERROR` во всех дверях записи в чужую учётку: update, delete, permissions, 2FA, freeze/unfreeze, handover, Telegram link/unlink, restoreRole; REST аватар; Шабнам — `assertTargetManageable` и превью `set_staff_permissions` (отказ до карточки, код `PROTECTED_OWNER`).
- Сторож в тесте: новая экспортная функция staffAdmin с `targetId/fromId` обязана звать защиту или стоять в списке исключений.

**Проверено:** `vitest run tests/protected-owner-account.test.ts` — 6/6.

**На проде:** миграция приедет с выкатом; проставить флаг владельцу — отдельной операцией с «да» владельца (`npx tsx scripts/mark-owner-account.ts --phone … --apply`).
