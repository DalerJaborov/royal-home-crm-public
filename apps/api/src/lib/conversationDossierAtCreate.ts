/**
 * ДОСЬЕ НОВОГО ЧАТА — ПРИ СОЗДАНИИ (24.12.2026, поток N2). Часть двери lib/conversationDossier.ts, вынесенная в лёгкий
 * модуль: её зовёт lib/customerConversationScope.ts (вставка строки чата), а дверь целиком тянет фото и Meta — через неё
 * область чата замкнулась бы в круг импортов. Здесь только поиск или заведение досье по транспортному id (одна дверь
 * lib/contactProfiles.ts) под рубильником «Досье собеседника из чатов»; ни одной записи в BotConversation.
 */
import { automationSwitchOn } from "./automationSwitches.js";
import { identitiesForMessengerChannel, resolveContactProfile } from "./contactProfiles.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/**
 * Сколько создание чата ждёт досье. Зовётся ВНУТРИ транзакции приёма (её срок — 5 с) и берёт второе соединение пула:
 * при всплеске новых чатов пул может быть занят самими транзакциями. Дольше — чат создаётся без досье, его привяжет
 * задание после хода (досье, если всё же заведётся, найдётся по тому же транспортному id; слияний здесь нет).
 */
const CREATE_WAIT_MS = 1_500;

export async function profileForNewConversation(channel: string, subscriberId: string): Promise<string | null> {
  try {
    const identities = identitiesForMessengerChannel(channel, subscriberId);
    if (identities.length === 0) return null;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), CREATE_WAIT_MS); timer.unref?.(); });
    const work = (async () => (await automationSwitchOn("chatDossierEnabled"))
      ? (await resolveContactProfile({ identities }))?.profileId ?? null : null)();
    work.catch(() => undefined);
    const outcome = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    if (outcome === "late") {
      void logSystemError("contact-profile", "Досье нового чата не успело за 1,5 с — чат создан без него, досье догонит после хода.",
        { dedupKey: "conversation-dossier-create-late", silent: true, quietPult: true });
      return null;
    }
    return outcome;
  } catch (err) {
    void logSystemError("contact-profile", `Досье нового чата не заведено, догонит после хода: ${describeError(err)}`,
      { dedupKey: "conversation-dossier-create", silent: true, quietPult: true });
    return null;
  }
}
