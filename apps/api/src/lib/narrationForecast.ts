import { narrationRemovesOldPosts } from "@royal-home/shared";
import { prisma } from "../db.js";
import { mediaExecutionMode } from "./mediaExecution.js";
import { loadNarrationConfiguration, NARRATION_STUCK_TEXT, unresolvedNarration } from "./narrationGeneration.js";
import { narrationClipRoute, type NarrationClipRoute, type NarrationRouteRefusal, type PicturePrice } from "./narrationClipRoute.js";
import { narrationPlannerOpen } from "./narrationPlan.js";
import { clipCountsAsPublished } from "./publishedClip.js";
import { narrationAccessForAgent } from "./staffNarration.js";
import { estimateNarrationPublishAt, republishBlockCode } from "./videoHandoff.js";

/**
 * ЧТО БУДЕТ С РОЛИКОМ — СЛОВАМИ (26.12.2026). Одна дверь для карточки подтверждения, ответа Шабнам, кнопки «Одобрить»
 * и CRM: выйдет ли ролик с новым голосом и когда, а если нет — почему и что сделать. Решение не своё, а то же, по
 * которому ролик потом собирает обход (narrationClipRoute.ts), поэтому обещание и дело не расходятся.
 */
type Lang = "ru" | "tg";
type Card = { price: number; currency: string };
export type NarrationForecast = { releases: boolean; code: NarrationClipRoute["kind"] | NarrationRouteRefusal | "SENDING_OFF" | "STATUS" | "AUTOPUBLISH_OFF"; voiceless: boolean; publishAt: Date | null; ru: string; tg: string; warning: string | null };

/** «завтра в 09:00», «в 14:15» (рус.) / «пагоҳ соати 09:00» (тадж.) — по Душанбе. */
export function publishTimeWords(at: Date, lang: Lang, now: Date = new Date()): string {
  const day = (x: Date) => x.toLocaleDateString("ru-RU", { timeZone: "Asia/Dushanbe" });
  const time = at.toLocaleTimeString("ru-RU", { timeZone: "Asia/Dushanbe", hour: "2-digit", minute: "2-digit" });
  const tomorrow = day(at) !== day(now);
  return lang === "tg" ? `${tomorrow ? "пагоҳ " : ""}соати ${time}` : `${tomorrow ? "завтра " : ""}в ${time}`;
}

const sum = (n: number) => Math.round(n).toLocaleString("ru-RU").replace(/\s/gu, " ");
const REFUSALS: Record<NarrationRouteRefusal | "SENDING_OFF" | "STATUS" | "AUTOPUBLISH_OFF", (p?: PicturePrice) => { ru: string; tg: string }> = {
  GONE: () => ({ ru: "Ролик не выйдет: объекта уже нет.", tg: "Видео намебарояд: объект дигар нест." }),
  CLOSED: () => ({ ru: "Ролик заново не выйдет: объект продан или снят с продажи.", tg: "Видео аз нав намебарояд: объект фурӯхта ё аз фурӯш гирифта шудааст." }),
  NARRATION_OFF: () => ({ ru: "Ролик заново не выйдет: у объекта выбрано «Без озвучки». Включите озвучку в карточке объекта.", tg: "Видео аз нав намебарояд: барои объект «Бе овоз» интихоб шудааст. Онро дар корти объект фаъол кунед." }),
  IN_MONTAGE: () => ({ ru: "Ролик сейчас у монтажёра: он вклеит этот голос, и ролик выйдет после монтажа.", tg: "Видео ҳоло дар дасти монтажёр аст: ӯ ҳамин овозро мегузорад ва видео баъди монтаж мебарояд." }),
  NO_CLIP: () => ({ ru: "Готового ролика в CRM нет: голос ляжет в ролик, когда его смонтируют, а сейчас в соцсетях ничего не поменяется.", tg: "Видеои тайёр дар CRM нест: овоз баъди монтаж гузошта мешавад, ҳоло дар шабакаҳо чизе иваз намешавад." }),
  VOICELESS_OFF: () => ({ ru: "Ролик заново НЕ выйдет: он вышел без озвучки CRM, а перевыпуск таких роликов выключен в Настройках (Озвучка). Попросите перемонтаж.", tg: "Видео аз нав НАМЕБАРОЯД: он бе овози CRM баромада буд ва азнавбарории чунин видеоҳо дар танзимот хомӯш аст. Монтажи навро хоҳиш кунед." }),
  MUSIC_OFF: () => ({ ru: "Ролик заново НЕ выйдет: он вышел без озвучки CRM, а «Своя музыка» в Настройках (Озвучка) выключена. Её включает руководство, или попросите перемонтаж.", tg: "Видео аз нав НАМЕБАРОЯД: он бе овози CRM баромада буд ва «Мусиқии худӣ» дар танзимот хомӯш аст. Онро роҳбарият фаъол мекунад, ё монтажи навро хоҳиш кунед." }),
  NO_TRACKS: () => ({ ru: "Ролик заново НЕ выйдет: в библиотеке музыки нет ни одного трека (Настройки, Озвучка). Загрузите музыку или попросите перемонтаж.", tg: "Видео аз нав НАМЕБАРОЯД: дар китобхонаи мусиқӣ ягон трек нест. Мусиқӣ бор кунед ё монтажи навро хоҳиш кунед." }),
  FILE_MISSING: () => ({ ru: "Ролик заново НЕ выйдет: файла вышедшего ролика на сервере уже нет, собирать не из чего. Попросите перемонтаж.", tg: "Видео аз нав НАМЕБАРОЯД: файли видео дигар дар сервер нест. Монтажи навро хоҳиш кунед." }),
  PICTURE_OLD_PRICE: (p) => ({
    ru: `Ролик заново НЕ выйдет: на картинке ролика набрана цена ${p?.status === "OLD" ? `${sum(p.amount)} сомони` : "прежняя"}, и голос спорил бы с картинкой. Попросите перемонтаж: монтажёр сделает ролик без цены.`,
    tg: `Видео аз нав НАМЕБАРОЯД: дар расми видео нархи ${p?.status === "OLD" ? `${sum(p.amount)} сомонӣ` : "кӯҳна"} навишта шудааст. Монтажи навро хоҳиш кунед.` }),
  STATUS: () => ({ ru: "Ролик заново не выйдет, пока объект забронирован или снят с продажи: голос ляжет на ролик, а в сеть он не уйдёт. Верните объекту статус «В продаже», потом нажмите «Опубликовать» в карточке.", tg: "То объект брон аст ё аз фурӯш гирифта шудааст, видео аз нав намебарояд. Аввал ҳолати «Дар фурӯш»-ро баргардонед." }),
  AUTOPUBLISH_OFF: () => ({ ru: "Сам ролик не выйдет: автопубликация выключена в Настройках. CRM положит голос на ролик, а выпустит его руководство, когда включит автопубликацию.", tg: "Видео худ аз худ намебарояд: нашри худкор дар Танзимот хомӯш аст. Онро роҳбарият фаъол мекунад." }),
  SENDING_OFF: () => ({ ru: "Отправка озвучек сейчас выключена на сервере: ролик не поменяется.", tg: "Фиристодани овозҳо ҳоло хомӯш аст: видео иваз намешавад." }),
};

const refusalOf = (code: keyof typeof REFUSALS) => REFUSALS[code];
function pictureWarning(p: PicturePrice | undefined): string | null {
  if (p?.status === "OLD") return `На картинке ролика набрана цена ${sum(p.amount)} сомони, она там останется. Чтобы убрать её, попросите перемонтаж.`;
  if (p?.status === "UNKNOWN") return "Проверьте картинку ролика: если монтажёр набрал на ней старую цену, она там останется. Тогда попросите перемонтаж.";
  return null;
}

/** Что будет с роликом после одобренной озвучки. `card` — цена, какой она станет (карточка подтверждения до записи). */
export async function narrationForecast(propertyId: string, card?: Card, now: Date = new Date()): Promise<NarrationForecast> {
  const route = await narrationClipRoute(propertyId, card);
  const refuse = (code: Parameters<typeof refusalOf>[0], picture?: PicturePrice): NarrationForecast =>
    ({ releases: code === "IN_MONTAGE", code, voiceless: false, publishAt: null, warning: null, ...refusalOf(code)(picture) });
  if (route.kind === "NONE") return refuse(route.code, route.picturePrice);
  if (mediaExecutionMode("NARRATION") !== "LIVE") return refuse("SENDING_OFF");
  if (route.kind === "MONTAJER") {
    return { releases: true, code: route.kind, voiceless: false, publishAt: null, warning: null, ...(route.published
      ? { ru: "Ролик уйдёт монтажёру заменить голос и выйдет заново, когда он его сдаст.", tg: "Видео барои иваз кардани овоз ба монтажёр меравад ва баъди супоридани ӯ аз нав мебарояд." }
      : { ru: "Голос вклеит монтажёр, и ролик выйдет, когда он его сдаст.", tg: "Овозро монтажёр мегузорад ва видео баъди супоридани ӯ мебарояд." }) };
  }
  const voiceless = route.kind === "MUSIC" && route.voiceless;
  const warning = route.kind === "MUSIC" ? pictureWarning(route.picturePrice) : null;
  if (!route.published) {
    return { releases: true, code: route.kind, voiceless, publishAt: null, warning, ru: "CRM сама положит голос на готовый ролик, и он выйдет в своё время.", tg: "CRM овозро худаш ба видеои тайёр мегузорад ва он дар вақташ мебарояд." };
  }
  const block = await republishBlockCode(propertyId);
  if (block) return { ...refuse(block), voiceless, warning };
  const at = await estimateNarrationPublishAt(propertyId, now).catch(() => null);
  const removes = narrationRemovesOldPosts((await loadNarrationConfiguration({ clones: "all" })).config);
  // TikTok чужой программе удалить пост не даёт (lib/remakeOldPosts.ts): старый там останется, пока его не уберут руками.
  const tiktok = removes && !!(await prisma.property.count({ where: { id: propertyId, publishedChannels: { has: "TIKTOK" } } }));
  const sound = route.kind === "MUSIC" ? { ru: "картинка прежняя, музыка из библиотеки, голос новый", tg: "расм ҳамон, мусиқӣ аз китобхона, овоз нав" } : { ru: "картинка и музыка прежние, голос новый", tg: "расму мусиқӣ ҳамон, овоз нав" };
  return { releases: true, code: route.kind, voiceless, publishAt: at, warning,
    ru: `CRM сама выпустит ролик заново${at ? ` примерно ${publishTimeWords(at, "ru", now)}` : ""}: ${sound.ru}. ${removes ? `Старые посты снимет, когда выйдет новый${tiktok ? "; в TikTok старый удалите сами, программе это не дают" : ""}.` : "Старые посты останутся рядом с новыми."}`,
    tg: `CRM видеоро худаш аз нав мебарорад${at ? `, тахминан ${publishTimeWords(at, "tg", now)}` : ""}: ${sound.tg}. ${removes ? `Постҳои кӯҳнаро баъди баромадани видеои нав нест мекунад${tiktok ? "; дар TikTok кӯҳнаашро худатон нест кунед" : ""}.` : "Постҳои кӯҳна дар паҳлӯи нав мемонанд."}` };
}

/** Первая буква строчной: «После одобрения ролик уйдёт…», но «CRM» остаётся как есть. */
export const afterApproval = (text: string): string => `После одобрения ${/^[A-ZА-Я]{2}/u.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1)}`;

export type EditNarrationPlan = { willVoice: boolean; needsApproval: boolean; releases: boolean; text: string | null; warning: string | null };
/**
 * ЧТО БУДЕТ С ГОЛОСОМ И РОЛИКОМ ПОСЛЕ СМЕНЫ ЦЕНЫ (26.12.2026): те же условия, что у requestNarrationAfterEdit. Зовут и
 * карточка подтверждения (`card` — новая цена), и ответ после записи. `renewVoice` — человек попросил озвучку и пост сам.
 * text null — ролика и озвучки у объекта нет, говорить не о чем.
 */
export async function narrationPlanAfterPrice(propertyId: string, input: { actorId?: string; renewVoice?: boolean; card?: Card; /** Озвучка только что создана как первая: её слушает человек. */ firstVoice?: boolean }, now: Date = new Date()): Promise<EditNarrationPlan> {
  const none = (text: string | null): EditNarrationPlan => ({ willVoice: false, needsApproval: false, releases: false, text, warning: null });
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: { id: true, narrationOff: true, publishedChannels: true, instagramUrl: true, videoHandoffStatus: true, narrationVersions: { select: { id: true }, take: 1 } } });
  if (!p) return none(null);
  const published = await clipCountsAsPublished(p.id, p);
  const hasVoice = p.narrationVersions.length > 0;
  if (!hasVoice && !input.renewVoice) {
    return none(published ? "Ролик в соцсетях останется прежним: озвучки CRM у объекта ещё не было. Нужен ролик с новой ценой, скажите Шабнам «озвучь и выложи»." : null);
  }
  if (p.narrationOff) return none("Ролик останется прежним: у объекта выбрано «Без озвучки». Включить можно в карточке объекта.");
  const { config, key } = await loadNarrationConfiguration({ clones: "all" });
  if (!narrationPlannerOpen(config, key)) return none(published || input.renewVoice ? "Новой озвучки и ролика не будет: автоозвучка сейчас выключена. Включает её руководство (Настройки, Озвучка)." : null);
  // Прежняя озвучка зависла (26.12.2026): новая сама не соберётся, пока её не сверят. Обещать нельзя — говорим, что сделать.
  const held = await unresolvedNarration(propertyId, now);
  if (held === "STUCK") return none(`Новая озвучка пока не соберётся, ролик останется прежним. ${NARRATION_STUCK_TEXT} После проверки CRM соберёт озвучку с новой ценой и пришлёт её на одобрение.`);
  const forecast = await narrationForecast(propertyId, input.card, now);
  const approver = !!input.actorId && !!(await narrationAccessForAgent(input.actorId, propertyId));
  // Поменявший цену одобряет новую озвучку сразу (21.11.2026); перевыпуск ролика без голоса CRM и первую озвучку — слушает.
  const needsApproval = forecast.voiceless || !hasVoice || !!input.firstVoice || !approver;
  return { willVoice: true, needsApproval, releases: forecast.releases, warning: forecast.warning,
    text: `Озвучка с новой ценой соберётся сама ${held ? "минуты через две: сейчас ещё готовится прежняя, со старой ценой она никуда не выйдет" : "примерно за минуту"}. ${needsApproval ? `Её нужно прослушать и одобрить: пришлю карточку с кнопкой. ${forecast.releases ? afterApproval(forecast.ru) : forecast.ru}` : `Одобрять отдельно не нужно. ${forecast.ru}`}` };
}
