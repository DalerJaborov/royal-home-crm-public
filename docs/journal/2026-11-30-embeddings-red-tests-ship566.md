# 2026-11-30 — шесть красных тестов ship #566 (эмбеддинги, этап 12)

Облачный прогон `ship` остановился на шести тестах. На чистом `origin/main` их причин нет вовсе (в `main` ещё нет
`SemanticEmbedding`, `lib/semanticIndex.ts`, `embeddingFailures.ts`, а `ai/embeddings.ts` не читает `GEMINI_EMBEDDING_MODEL`
при загрузке) — красное только на ветке, от нашей правки.

| Тест | Причина | Что сделано |
|---|---|---|
| `instagram-profile-cache`, `instagram-token-refresh` | узкая подмена `geminiTransport.js` без `importOriginal`; новая цепочка `meta → embeddingSearch → embeddings` читает `GEMINI_EMBEDDING_MODEL` при загрузке | подмена через `importOriginal` (то же требует `audit:mocks`) |
| `bot-ai-daily-budget` | фабрика подмены `ai/client.js` обращалась к `callAi` до его объявления: цепочка `embeddings → seoGenerator → client` стала запускать её раньше | `callAi` и счётчик ответов — через `vi.hoisted` |
| `client-merge-moves-every-link` | новая ссылка `SemanticEmbedding.clientId` не занесена ни в «переносится», ни в «остаётся» | `MERGE_LINKS_LEFT_BEHIND` с причиной (дубль в Корзине, вектор основной карточки пересчитывает фон, каскад при удалении) |
| `client-similar-notes-system-lines` | `lib/semanticIndex.ts` читает `requirementsNotesPlain` (select), сторож «одна дверь записи» не знал про читателя | файл добавлен в `PLAIN_COLUMN_FILES` (только чтение) |
| `embeddings-failures` | очередь фона общая на всю базу процесса: объекты других файлов (updatedAt из будущего, вектора нет) стоят раньше наших, тик берёт 20 — наш плохой объект до Google не доходил («expected 0 to be 1», на повторе 2). Воспроизведено локально 80 «болотными» объектами | `tests/helpers/embeddingQueue.ts::leaveOnlyOwnInEmbeddingQueue` помечает чужие посчитанными; тот же дефект закрыт и в `embeddings-v2` (прошёл в CI по везению) |

Проверка: семь файлов вместе — 75/75 на временной базе (UTC); `embeddings-v2`/`embeddings-failures` — и на «болоте» из 80 объектов.
