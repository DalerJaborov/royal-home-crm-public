import { prisma } from "../db.js";
import { logSystemError } from "./systemError.js";
import { describeError } from "./describeError.js";
import { EDITOR_HOLDER_WHERE, dispatchToEditor, nextInQueue } from "./videoHandoff.js";
import { alertMontageStuck } from "./videoHandoffStaleAlarm.js";
import { sendToMontajer } from "./montageObservers.js";
import { currentMontajerTexts } from "./montajerTexts.js";

/**
 * ОЧЕРЕДЬ МОНТАЖА ПЕРЕХОДИТ К ТЕКУЩЕМУ МОНТАЖЁРУ (решение владельца 10–11.11.2026:
 * «когда мы удаляем монтажёра, всё идёт к новому монтажёру»).
 *
 * Живой случай 10.11: монтажёра Сади заменили на Бону (Settings.videoMontajerAgentId),
 * Сади отключили. Объекты в очереди (QUEUED) и так уходят тому, кто стоит в
 * Настройках в момент выдачи места, — с ними беды нет. Беда с держателем места
 * (EDITOR_HOLDER_WHERE): его исходники уже были доставлены СТАРОМУ монтажёру
 * (`videoHandoffDeliveredAt` стоит), и сторож досылки (videoHandoffRedelivery.ts)
 * считал объект доставленным и молчал. Новый монтажёр не получал ничего, очередь
 * стояла за объектом, которого у него нет.
 *
 * Отметка «файл у монтажёра» живёт по каждому ролику и по id монтажёра
 * (PropertyVideo.montajerDeliveredToId), поэтому признак простой и точный:
 * держатель «доставлен», а хотя бы один его ролик доставлен ДРУГОМУ монтажёру,
 * не текущему. Тогда досылаем недостающее текущему (`resend: "missing"` — только
 * то, чего у него нет).
 *
 * ПОВТОР НЕ ШЛЁТ ВТОРОЙ РАЗ. dispatchToEditor при захвате гасит
 * `videoHandoffDeliveredAt`, а при успехе ставит отметки роликов на текущего
 * монтажёра — в обоих случаях признак выше перестаёт выполняться. Не дошло —
 * дальше это обычная недоставка, её досылает сторож со своей паузой и тревогами.
 *
 * Зовётся сторожем досылки раз в 5 минут — это ловит ЛЮБОЙ способ смены
 * монтажёра: экран Настроек, точку возврата настроек, правку базы руками.
 */
export async function handOverHolderToCurrentMontajer(
  currentMontajerAgentId: string,
  now: Date = new Date()
): Promise<boolean> {
  const holder = await prisma.property.findFirst({
    where: { ...EDITOR_HOLDER_WHERE, videoHandoffDeliveredAt: { not: null } },
    select: { id: true, shortId: true, videoHandoffDispatchStartedAt: true, videoHandoffTextTaskToId: true },
  });
  if (!holder) return false;
  // Живая отправка идёт прямо сейчас (её отметку гасит сама отправка) — не мешаем.
  if (
    holder.videoHandoffDispatchStartedAt &&
    now.getTime() - holder.videoHandoffDispatchStartedAt.getTime() < LIVE_DISPATCH_WINDOW_MS
  ) {
    return false;
  }
  const previousMontajerAgentId = await previousMontajerOf(holder, currentMontajerAgentId);
  if (!previousMontajerAgentId) return false;

  void logSystemError(
    "video-handoff",
    `Объект №${holder.shortId} был у прежнего монтажёра — передаю текущему монтажёру из Настроек`
  );
  let delivered = false;
  try {
    delivered = await dispatchToEditor(holder.id, currentMontajerAgentId);
  } catch (err) {
    void logSystemError(
      "video-handoff",
      `Объект №${holder.shortId}: передача новому монтажёру упала: ${describeError(err)} — дошлёт сторож досылки`
    );
    return false;
  }
  if (delivered) await tellPreviousMontajerHandedOver(previousMontajerAgentId, holder.shortId);
  return delivered;
}

/**
 * Держатель места у ДРУГОГО монтажёра, не у текущего: id прежнего или null. Признак — отметка «файл у монтажёра» по
 * роликам, а у перемонтажа БЕЗ ФАЙЛОВ (цена на картинке, ревью #678) роликов на сервере нет — там отметка на самом
 * объекте, кому ушло задание текстом (`videoHandoffTextTaskToId`, пишет lib/videoHandoff.ts при доставке).
 */
export async function previousMontajerOf(
  holder: { id: string; videoHandoffTextTaskToId: string | null },
  currentMontajerAgentId: string
): Promise<string | null> {
  const foreign = await prisma.propertyVideo.findFirst({
    where: {
      propertyId: holder.id,
      montajerDeliveredAt: { not: null },
      montajerDeliveredToId: { not: null },
      NOT: { montajerDeliveredToId: currentMontajerAgentId },
    },
    select: { montajerDeliveredToId: true },
  });
  if (foreign?.montajerDeliveredToId) return foreign.montajerDeliveredToId;
  if (holder.videoHandoffTextTaskToId && holder.videoHandoffTextTaskToId !== currentMontajerAgentId
    && (await prisma.propertyVideo.count({ where: { propertyId: holder.id } })) === 0) return holder.videoHandoffTextTaskToId;
  return null;
}

/**
 * «ОБЪЕКТ №N ПЕРЕДАН ДРУГОМУ МОНТАЖЁРУ» — ОДНА ФУНКЦИЯ (28.11.2026; было два места: здесь и сохранение
 * Настроек в routes/settings.ts). Прежнему — только если он ещё работает: уволенному в личный Telegram
 * про объекты агентства не пишем. Не бросает: молчание прежнего монтажёра не ломает передачу и Настройки.
 */
export async function tellPreviousMontajerHandedOver(previousMontajerAgentId: string, shortId: number): Promise<void> {
  try {
    const old = await prisma.agent.findFirst({
      where: { id: previousMontajerAgentId, isActive: true },
      select: { telegramChatId: true },
    });
    if (!old?.telegramChatId) return;
    const texts = await currentMontajerTexts();
    await sendToMontajer(old.telegramChatId, texts.handedOver(shortId), { copy: true, propertyShortId: shortId });
  } catch {
    // best effort
  }
}

/** То же окно, что HANDOFF_DISPATCH_BUSY_WINDOW_MS в videoHandoff.ts. */
const LIVE_DISPATCH_WINDOW_MS = 15 * 60 * 1000;

/**
 * КТО МОНТАЖЁР — ОДНО ПРАВИЛО (19.11.2026). Монтажёр — тот, кто назначен в Настройках
 * (Settings.videoMontajerAgentId), и он не отключён. Роль сотрудника НЕ важна: на проде
 * назначенный монтажёр заведён с ролью MARKETING, а передача озвучки искала роль EDITOR —
 * исходники он получал (очередь роль не смотрит), а голос ни разу. Очередь монтажа,
 * передача озвучки и её сверка перед отправкой берут это условие отсюда.
 */
export function usableMontajerWhere(montajerAgentId: string) {
  return { id: montajerAgentId, isActive: true } as const;
}

/** Монтажёр в Настройках есть и работает? Отключённому ролики не уходят никогда (G4). */
export async function currentMontajerIsUsable(montajerAgentId: string | null | undefined): Promise<boolean> {
  if (!montajerAgentId) return false;
  return (await prisma.agent.count({ where: usableMontajerWhere(montajerAgentId) })) > 0;
}

export const NO_MONTAJER_ALARM_TAG = "video-handoff-no-montajer";
const NO_MONTAJER_ALARM_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * МОНТАЖЁРА НЕТ, А РОЛИКИ ЖДУТ — ТРЕВОГА, А НЕ ТИШИНА (11.11.2026). Монтажёра
 * сняли в Настройках или уволили (agentSettingsCleanup снимает его из
 * настройки): передавать некому. Раньше это была строка в журнале ошибок, и
 * очередь стояла молча. Теперь — тревога модераторам монтажа (пуш + CRM +
 * наблюдателям в Telegram) раз в 6 часов, пока монтажёра не выберут; ночью
 * не будим (alertMontageStuck), утром сторож повторит.
 *
 * Ничего не ждёт (ни держателя места, ни очереди) — тревоги нет.
 */
export async function alertNoMontajerIfWorkWaits(now: Date = new Date()): Promise<boolean> {
  const settings = await prisma.settings.findUnique({
    where: { id: "singleton" },
    select: { videoHandoffEnabled: true, videoMontajerAgentId: true },
  });
  if (!settings?.videoHandoffEnabled) return false;
  if (await currentMontajerIsUsable(settings.videoMontajerAgentId)) return false;
  const [holder, head, queuedCount] = await Promise.all([
    prisma.property.findFirst({ where: EDITOR_HOLDER_WHERE, select: { shortId: true } }),
    nextInQueue(),
    prisma.property.count({ where: { videoHandoffStatus: "QUEUED", deletedAt: null } }),
  ]);
  const firstShortId = holder?.shortId ?? head?.shortId ?? null;
  if (firstShortId === null) return false;
  const parts: string[] = [];
  if (holder) parts.push(`объект №${holder.shortId} ждёт монтажа`);
  if (queuedCount > 0) parts.push(`в очереди ещё ${queuedCount}`);
  return alertMontageStuck({
    shortId: firstShortId,
    title: "🎬 Монтажёр не назначен",
    body:
      `Ролики некому монтировать: ${parts.join(", ")}. ` +
      "Выберите монтажёра в Настройках → Каналы → «Монтажёр ручной передачи» — всё, что ждёт, уйдёт ему само.",
    tag: NO_MONTAJER_ALARM_TAG,
    minIntervalMs: NO_MONTAJER_ALARM_INTERVAL_MS,
    now,
  });
}
