/**
 * ДОСЬЕ НОВОГО ЧАТА — ДО ТРАНЗАКЦИИ ПРИЁМА (24.12.2026, поток N2). Часть двери lib/conversationDossier.ts, вынесенная в
 * лёгкий модуль: её зовут входы приёма сообщения (customerPropertyAdmission, customerHeldMessage, customerIngressRecovery,
 * whatsappServiceEvents, messengers/conversationStore), а дверь целиком тянет фото и Meta — круг импортов.
 *
 * Зовётся ДО `prisma.$transaction` приёма (ревью: второе соединение пула внутри транзакции приёма при всплеске новых чатов
 * могло не дождаться очереди). Готовый id передаётся в `ensureScopedBotConversation({ contactProfileId })`, и ссылка ложится
 * в саму вставку строки чата (вставка ревизию привязки не двигает). Сбой, рубильник выключен или ответ дольше 1,5 с — чат
 * создаётся без ссылки: досье заведёт задание после хода, а читатели найдут его по признаку канала
 * (contactProfiles.findConversationDossier). Ни одной записи в BotConversation здесь нет.
 */
import { prisma } from "../db.js";
import { automationSwitchOn } from "./automationSwitches.js";
import { identitiesForMessengerChannel, resolveContactProfile } from "./contactProfiles.js";
import { describeError } from "./describeError.js";
import { logSystemError } from "./systemError.js";

/** Сколько приём сообщения ждёт досье нового чата. Дольше — чат без ссылки, досье догонит задание после хода. */
const CREATE_WAIT_MS = 1_500;

/**
 * Досье для чата, которого ещё нет. null — чат уже есть (у существующего чата ссылка не меняется никогда), канал не даёт
 * признака, рубильник выключен или досье не успело. Никогда не бросает.
 */
export async function dossierForNewChat(channel: string, subscriberId: string): Promise<string | null> {
  try {
    const identities = identitiesForMessengerChannel(channel, subscriberId);
    if (identities.length === 0) return null;
    // Есть хоть один чат этого собеседника в канале — новый, скорее всего, не создаётся (или это второй номер WhatsApp:
    // его досье найдётся по тому же признаку). Лишний поиск на каждом сообщении не нужен.
    if (await prisma.botConversation.findFirst({ where: { channel: channel as never, subscriberId }, select: { id: true } })) return null;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), CREATE_WAIT_MS); timer.unref?.(); });
    const work = (async () => (await automationSwitchOn("chatDossierEnabled"))
      ? (await resolveContactProfile({ identities }))?.profileId ?? null : null)();
    work.catch(() => undefined);
    const outcome = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    if (outcome === "late") {
      void logSystemError("contact-profile", "Досье нового чата не успело за 1,5 с — чат создан без ссылки, досье догонит после хода.",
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
