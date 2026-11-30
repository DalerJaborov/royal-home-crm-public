# 2026-11-30 — публикация версии бота упёрлась в «revision_advance_unbounded»

**Что.** В `lib/customerAgentOwnerPolicy.ts` предел числа корней цепочки версий (`DISTINCT candidateRevisionId, cohortId` по `CustomerAgentRolloutAssignment` lane=CORE) поднят со 100 до 1000 (`LIMIT 1001`, отказ при `>1000`).

**Почему.** На проде корней стало ровно 101 (по одной версии на каждую выкатку и обновление с 8.11). Любая публикация, кнопка «Обновить версию бота» и автоподхват (`customerAgentAutoRefresh`) падали с 409 `revision_advance_unbounded`, а новая версия кода не совпадала с активной: бот молчал в WhatsApp с 15:55 до починки (37 входящих HELD `current_artifact_revision_mismatch`). Каждая проверка достижимости — один SQL-вызов `customer_agent_revision_reachable`, 1000 корней — секунды, не лавина.

**Проверено.** Прод, чтение: 1522 назначения, 101 корень (ФАКТ). Сборка и существующие тесты `customer-agent-revision-advance-postgres` / `owner-controls-postgres` в CI.

**Осталось.** Корни растут ~10–15 в день: нужна чистка или сворачивание старых корней (план «только новый бот, без ручных версий»). Предел 1000 хватит на ~2 месяца.
