/**
 * ДОСЬЕ ДЛЯ СТАРЫХ ЧАТОВ (24.12.2026, поток N2; владелец сказал «Да» на заполнение 1 123 старых чатов — запускает
 * диспетчер ПОСЛЕ выката, не автор правки).
 *
 * Что делает: проходит чаты без своей ссылки на досье порциями и для каждого — та же дверь, что задание после хода
 * (lib/conversationDossier.ts → syncConversationDossier): найти досье по признаку канала или завести его, засеять счётчик
 * сообщений и язык (только у заведённого здесь), переложить то, что бот узнал (роль, район, комнаты, бюджет словами).
 * СТРОКУ ЧАТА НЕ МЕНЯЕТ (ссылка чата ядра входит в его привязку: её смена стёрла бы память бота и могла бы изменить, какие
 * чаты видит агент). Чат с открытым ходом пропускается — его возьмёт следующий запуск или задание после хода. Повторный
 * запуск безопасен: досье находится по тому же признаку, второе не заводится, касания второй раз не складываются.
 *
 * Без `--apply` базу НЕ меняет: только считает и печатает ЧИСЛА (ни имён, ни номеров, ни идентификаторов).
 * Рубильник «Досье собеседника из чатов» выключен — запись не идёт (пробный прогон всё равно считает).
 * Фото здесь не берутся (сотни запросов к Meta разом); их догонит обычный ход.
 *
 * ЗАПУСК (из apps/api локально; на проде — внутри контейнера api собранным файлом, scripts/ и tsx в образ не входят):
 *     npx tsx src/lib/backfillChatDossiers.ts                         — пробный прогон: сколько чатов и что с ними
 *     npx tsx src/lib/backfillChatDossiers.ts --apply --batch=100 --pause-ms=500
 *     docker compose -f docker-compose.prod.yml --env-file .env.production exec api \
 *       node dist/lib/backfillChatDossiers.js [--apply] [--batch=100] [--limit=N] [--pause-ms=500]
 */
import { pathToFileURL } from "node:url";
import { prisma } from "../db.js";
import { backfillChatDossiers, type ChatDossierBackfillStats } from "./conversationDossier.js";

function numberArg(name: string): number | undefined {
  const raw = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (!raw) return undefined;
  const value = Number.parseInt(raw.slice(name.length + 3), 10);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Только числа: строка журнала прогона не несёт ни одного персонального значения. */
export function chatDossierBackfillLine(stats: ChatDossierBackfillStats, apply: boolean): string {
  return `${apply ? "запись" : "пробный прогон"}: ` + [`просмотрено ${stats.scanned}`, `без транспортного id ${stats.noIdentity}`,
    `с данными из переписки ${stats.withChatData}`, `досье уже есть ${stats.found}`, `ход открыт (пропущено) ${stats.busy}`,
    ...(apply ? [`досье заведено ${stats.created}`, `ошибок ${stats.failed}`] : [])].join(", ");
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const stats = await backfillChatDossiers({ apply, batch: numberArg("batch"), limit: numberArg("limit"),
    pauseMs: numberArg("pause-ms") ?? (apply ? 500 : 0),
    onBatch: progress => console.log(chatDossierBackfillLine(progress, apply)) });
  console.log(`ИТОГО ${chatDossierBackfillLine(stats, apply)}`);
  if (stats.failed > 0) process.exitCode = 1;
}

// Только прямой запуск (как lib/backfillJobApplications.ts): import из сборки не должен запускать проход.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch(err => {
      console.error("Заполнение досье прервано:", err instanceof Error ? err.message : "ошибка");
      process.exitCode = 1;
    })
    .finally(() => void prisma.$disconnect());
}
