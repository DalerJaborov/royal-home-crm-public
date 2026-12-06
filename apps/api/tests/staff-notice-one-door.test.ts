import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * СТОРОЖ ОДНОЙ ДВЕРИ «НЕ ПРИСЫЛАТЬ ТАКОЕ» (владелец 10.11.2026, ревью 11.11).
 *
 * 1. Сообщение сотруднику в Telegram по почину CRM идёт через
 *    telegram/staffNotice.ts::sendStaffNotice — иначе у него нет вида, кнопки
 *    «🔕 Не присылать такое» и проверки личных отключений.
 *    Сторож считает ВЫЗОВЫ функций отправки из telegram/api.ts в каждом файле —
 *    по импорту, а не по слову telegramChatId: чат сотрудника приходит и
 *    переменной (`sendMontageCopies(…, (chatId) => sendMessage(chatId, …))`).
 *    Число в списке ниже — точное: новый вызов в любом файле краснит прогон
 *    (решить: через дверь или вписать с причиной), а исчезнувший — тоже
 *    (устаревшая запись не должна молча прикрывать будущий обход).
 * 2. Push CRM без вида (`kind`) человек выключить не может вовсе. Таких вызовов
 *    PUSH_WITHOUT_KIND_BASELINE; число только убывает.
 */
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

/** Файл → сколько в нём прямых отправок в Telegram и почему они мимо двери. */
const DIRECT_TELEGRAM_SENDS: Record<string, { calls: number; why: string }> = {
  "telegram/staffNotice.ts": { calls: 2, why: "сама дверь" },
  "lib/shabnamRoles/dailyRecap.ts": { calls: 3, why: "через дверь (deliver): итог дня от Шабнам с картинкой; длинный текст — фото с первой строкой и весь текст следом (подпись к фото до 1024 знаков), 28.11.2026" },
  "lib/shabnamRoles/priceWatch.ts": { calls: 1, why: "через дверь (deliver): «цена не по рынку» агенту с картинкой (28.11.2026)" },
  "lib/shabnamRoles/groupDoor.ts": { calls: 11, why: "стикер/гифка/мем по просьбе человека (deliverFunMedia, 30.11.2026), серия «жизни» с голосом и дополнительными сообщениями; ранее: поздравления и «жизнь Шабнам» (сообщение одним стикером, гифка GIPHY, 29.11.2026; реакция — setMessageReaction, не сообщение) в ГРУППУ команды, не в личку: свой журнал ShabnamGroupPost, повод один раз, «Шабнам, помолчи» уважается (28.11.2026)" },
  "lib/shabnamPacing.ts": { calls: 2, why: "«печатает…» и отложенная реакция человеческого темпа: не сообщения, а индикатор и эмодзи на чужое сообщение (30.11.2026)" },
  "lib/shabnamRoles/stickers.ts": { calls: 1, why: "ответ руководителю на присланный им стикер «запомнила/убрала» (28.11.2026)" },
  "lib/shabnamRoles/marketCards.ts": { calls: 2, why: "карточки рынка RU+TJ в ответ на просьбу самого человека (compare_market, 28.11.2026)" },
  "lib/shabnamRoles/whyNotSelling.ts": { calls: 2, why: "карточки «почему не продаётся» агенту по его просьбе (why_not_selling, 28.11.2026)" },
  "lib/paymentReminders.ts": { calls: 1, why: "через дверь; прямая — ответ на нажатое «✅ Оплатил»" },
  "lib/agentSharePost.ts": { calls: 4, why: "пост идёт через дверь (deliver); прямая — «📋 Текст поста» по нажатию" },
  "telegram/assistantPropertyOffers.ts": { calls: 3, why: "предложение коллеге — через дверь (deliver); карточка «кому подходит» — ответ автору" },
  "lib/botSilenceWatch.ts": { calls: 1, why: "через дверь (deliver); своя доставка — без звука ночью и с таймаутом: тревога «бот замолчал» директору и администратору (27.11.2026)" },
  "lib/loginSmsCode.ts": { calls: 1, why: "код входа — безопасность учётки, выключать нельзя" },
  "lib/telegramAgentLink.ts": { calls: 9, why: "ответ на привязку чата, которую человек сам начал: кодом или (24.11.2026) кнопкой «Поделиться номером» после /start staff; 25.11.2026 — «привязка по номеру выключена», ответ на ввод кода подтверждения, вопрос «перепривязать этот Telegram?» и ответ на нажатую им кнопку" },
  "lib/newcomerChain.ts": { calls: 1, why: "цепочка новичка (29.11.2026): ответ на /start, который человек сам открыл по ссылке из СМС, и следующий шаг после его же входа в группу; напоминание одно на шаг; рубильник welcomeChainEnabled. Ссылки-приглашения личные — тип уведомлений «Не присылать» к ним не применим" },
  "telegram/assistantGroupLink.ts": { calls: 1, why: "ответ в личку на /start g_<код>, который человек сам нажал под кнопкой «Подключиться» в группе (28.11.2026)" },
  "telegram/assistantGroupNewcomer.ts": { calls: 2, why: "непривязанному в группе: короткая подсказка привязки только в ответ на его обращение, не чаще раза в 6 часов (24.11, 26.11.2026); он не сотрудник CRM, двери «Не присылать» у него нет. Приветствие нового участника группы — одно сообщение в общий чат, один раз на человека (26.11.2026)" },
  "lib/telegramModeration.ts": { calls: 11, why: "рабочая очередь модератора с кнопками решения" },
  "telegram/clipReviewBot.ts": { calls: 4, why: "ролик на проверку модератору — рабочая очередь, плюс одна весть хозяину «опубликован сам» (ответ по его ролику, не сам почин)" },
  "lib/montageObservers.ts": { calls: 3, why: "задание монтажёру и копия наблюдателю — рабочий канал монтажа" },
  "lib/videoHandoff.ts": { calls: 4, why: "передача исходников монтажёру — рабочий канал монтажа; четвёртая — «тяжёлый файл» с кнопками под ним (sendMessageWithButtons) или без них (sendMessage), 28.11.2026" },
  "lib/videoHandoffStaleAlarm.ts": { calls: 1, why: "копия напоминания монтажа наблюдателям (sendMontageCopies) — рабочий канал монтажа" },
  "lib/narrationDelivery.ts": { calls: 4, why: "файл озвучки и её текст монтажёру (текст длиннее подписи — отдельным сообщением) и их копия наблюдателям через sendMontageCopies — рабочий канал монтажа" },
  "telegram/assistantNarration.ts": { calls: 14, why: "озвучка агенту на одобрение — рабочая карточка с кнопками, раз на версию без напоминаний (#149, решение владельца 10.11); ответы на «Править текст», включая «отмену»" },
  "telegram/assistantFreeNarration.ts": { calls: 50, why: "с 06.12.2026 озвучка без карточки выбора: статусы «пишу / озвучиваю», отказы словами и кнопки «написать / как есть»; «озвучь текст»: кнопки голосов и файл в ответ на просьбу самого человека, без напоминаний (16.11.2026); с 23.11.2026 ещё черновики текста, рекламный текст и кнопка «Озвучить этот текст»: всё ответ на просьбу или сообщение самого человека; с 24.11.2026 ещё голос по одному с кнопками (ответ на нажатие человека)" },
  "telegram/voicePickerCard.ts": { calls: 4, why: "карточка выбора голоса в «озвучь текст»: образец-плеер с кнопками и строка «Отменено / готовлю» — ответ на просьбу и нажатия самого человека, без напоминаний (24.11.2026)" },
  "telegram/staffClip.ts": { calls: 18, why: "ответы сотруднику на присланный им ролик и кнопки выбора объекта (#149), распознанные кандидаты и «без объекта», сбой долгой части из очереди чата (21.11.2026)" },
  "telegram/staffSocialPost.ts": { calls: 19, why: "пост без объекта: превью (длинная подпись отдельным сообщением), кнопки и ответы на присланный сотрудником ролик или альбом, «пост убран» на нажатую кнопку (21.11.2026)" },
  "lib/staffSocialPostSweep.ts": { calls: 1, why: "одна строка сотруднику, чьё нажатие («Опубликовать», «Готов», подготовка поста) сорвал перезапуск сервера: что нажать ещё раз (21.11.2026)" },
  "telegram/staffSocialPostResult.ts": { calls: 1, why: "итог публикации тому, кто сам нажал «Опубликовать» у Шабнам (21.11.2026)" },
  "lib/somonLeads/sendReserved.ts": { calls: 2, why: "заявка с Somon за агентом: выключить = потерять клиента; отдельное решение владельца" },
  "lib/askCandidatePhone.ts": { calls: 1, why: "кандидат на вакансию, не сотрудник" },
  "lib/conversationDelivery.ts": { calls: 4, why: "ответ клиенту в его переписке" },
  "lib/photoPosts.ts": { calls: 1, why: "пост в канал компании" },
  "lib/socialPublish.ts": { calls: 1, why: "публикация в канал компании" },
  "messengers/telegramDirectMessages.ts": { calls: 5, why: "переписка с клиентом" },
  "messengers/telegramGroupComments.ts": { calls: 3, why: "комментарии под постами канала" },
  "routes/expenseWorkspace.ts": { calls: 1, why: "выгрузка CSV по кнопке самого человека" },
  "lib/reportPdf/ownTelegram.ts": { calls: 1, why: "PDF-отчёт себе в Telegram по просьбе самого человека: кнопка «В Telegram» на экране отчётов (#189) и просьба Шабнам «пришли финансовый отчёт PDF» (27.11.2026) — одна дверь, получатель только свой привязанный чат, не чаще раза в минуту" },
  "telegram/staffOnlyNotice.ts": { calls: 1, why: "памятка «бот только для сотрудников» (27.11.2026): ответ НЕЗНАКОМОМУ человеку на его же сообщение в личке бота, не чаще раза в 10 минут на чат; он не сотрудник CRM, вида уведомлений и кнопки «Не присылать» у него нет; выключается рубильником telegramStaffOnlyEnabled" },
  "lib/reportPdf/monthlyFinance.ts": { calls: 1, why: "месячный финансовый PDF 1–3 числа руководству (директор, администратор, учредитель с правом на финансы — круг одной дверью findAutoPdfRecipients, 27.11.2026): рубильник в Настройках, по умолчанию выключен (#189)" },
  "telegram/bot.ts": { calls: 16, why: "ответы на сообщения и кнопки человека (включая просьбу номера клиенту, снятие кнопки и «ссылка устарела» на /start с просроченным кодом привязки, 25.11)" },
  "telegram/assistantBot.ts": { calls: 50, why: "причина, по которой «Показать снова» не удалось, — ответ на нажатую кнопку (06.12.2026); ответы помощницы на просьбу человека (включая снятие клиентской кнопки номера на /start, /new и своём контакте; в личке 29.11.2026: вопрос «что сделать с записью», «пришлите стикер» — ответ на сообщение человека; отказ от удаления — #556; «забудь про меня» в личке — ответ человеку); подсказка в группе на /start и «меню» и «как подключить» раз в 10 минут, текстовое приветствие, если голос не ушёл, отметка нажавших /start при подключении группы (23.11.2026); одна короткая фраза на «меню» в группе вместо длинного вступления, не чаще раза в 10 минут (30.11.2026); ответ «показывать больше нечего» на просьбу «ещё» по объектам (05.12.2026)" },
  "telegram/assistantDelivery.ts": { calls: 7, why: "доставка ответа помощницы на просьбу" },
  "telegram/assistantVoice.ts": { calls: 8, why: "голосовой ответ на просьбу; седьмая — голос учебного клиента в ответ на ход стажёра (sendPersonaVoice, 29.11.2026); восьмая — образец голоса с подписью: получатель только свой личный чат сотрудника, он сам нажал «Прислать мне образцы» (lib/shabnamVoiceSamples.ts, 06.12.2026)" },
  "telegram/traineeTraining.ts": { calls: 10, why: "тренировка стажёра: карточка, реплики учебного клиента и разбор только в ответ на сообщение самого стажёра в личке, не по почину Шабнам (29.11.2026)" },
  "telegram/assistantReadResults.ts": { calls: 3, why: "карточка/список в ответ на просьбу" },
  "telegram/assistantStaffPropertyCard.ts": { calls: 5, why: "карточка объекта по просьбе" },
  "telegram/assistantPropertyPages.ts": { calls: 6, why: "кнопка «Ещё» под карточками, «Показать остальные», когда своих нет (06.12.2026), и ответы на нажатие — только по просьбе самого человека, без напоминаний (05.12.2026)" },
  "telegram/assistantPropertyDraft.ts": { calls: 39, why: "мастер объекта — ответы на шаги человека, в том числе на присланный файл с описанием и на «готово / создавай» словами (21.11); сбой ролика из пачки сразу, итог пачки одной карточкой (26.11)" },
  "telegram/assistantPhotoQuality.ts": { calls: 2, why: "мастер объекта — ответ на присланное человеком сжатое фото (вопрос раз на черновик, #148)" },
  "telegram/assistantConfirmationPhotos.ts": { calls: 2, why: "фото к подтверждению, которое человек запросил" },
  "telegram/assistantExpenseAlbum.ts": { calls: 1, why: "ответ на присланный альбом чеков" },
  "telegram/assistantExpenseBatchIntake.ts": { calls: 5, why: "ответ на присланные расходы" },
  "telegram/assistantExpenseCard.ts": { calls: 11, why: "карточка расходов по просьбе и ответ на нажатую кнопку («Показать снова», «уже записаны», истёкшая)" },
  "telegram/assistantExpenseFollowup.ts": { calls: 1, why: "ответ на «внеси расходы» без данных: одной фразой, чего не хватает (17.11.2026)" },
  "telegram/assistantExpenseReceipt.ts": { calls: 4, why: "ответ на присланный чек" },
  "lib/ownershipTransferRecord.ts": { calls: 1, why: "директору: карточка «РОП передал» с кнопками «Подтвердить» / «Отклонить» — рабочая очередь решений директора (16.11.2026), выключается рубильником ropTransferAlertEnabled" },
  "lib/lessons/sender.ts": { calls: 4, why: "видеоуроки по CRM: файл и подпись в ответ на просьбу самого человека («скинь урок», «скинь все уроки»), без напоминаний и по своему почину; 28.11.2026" },
  "ai/assistant/tools/lessonTools.ts": { calls: 2, why: "ссылка на Академию (обложка с подписью, запасной путь текстом) в ответ на просьбу самого человека («пришли уроки», «как обучиться»), не чаще раза в минуту на чат; без напоминаний и по своему почину; 29.11.2026" },
  "telegram/voiceCloneBot.ts": { calls: 22, why: "клон голоса (29.11.2026): ответы человеку на его просьбу «озвучивай моим голосом» / «удали мой голос», его согласие и запись; сам ничего не шлёт" },
  "lib/shabnamRoles/birthdayCheck.ts": { calls: 1, why: "извинение в группе — ответ на сообщение самого человека «это не мой день» (06.12.2026); вопрос о дате идёт через sendStaffNotice" },
  "telegram/transferReviewBot.ts": { calls: 2, why: "ответ директору на нажатую им кнопку «Подтвердить» / «Отклонить»" },
};
const PUSH_WITHOUT_KIND_BASELINE = 107;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "generated" ? [] : files(p);
    return p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/** Вызовы send*-функций, импортированных из telegram/api.ts (с учётом `as`). */
function telegramSendCalls(source: string, file: string): number {
  const names = new Set<string>();
  for (const m of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    const from = m[2]!;
    const fromApi = /(?:^|\/)telegram\/api\.js$/.test(from) || (file.startsWith("telegram/") && from === "./api.js");
    if (!fromApi) continue;
    for (const part of m[1]!.split(",")) {
      const [orig, alias] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      // removeKeyboard и requestContact — тоже sendMessage (21.11.2026: привязка сотрудника снимает клиентскую кнопку).
      if (orig && /^(send|removeKeyboard$|requestContact$)/.test(orig)) names.add((alias ?? orig).trim());
    }
  }
  let count = 0;
  for (const name of names) count += [...source.matchAll(new RegExp(String.raw`\b${name}\(`, "g"))].length;
  return count;
}

/** Вызовы sendPushToAgent(s) с литералом без вида (`kind`). Переданную переменную не судим. */
function pushCallsWithoutKind(source: string): number {
  let count = 0;
  const re = /\bsendPushToAgents?\(/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (/function\s+$/.test(source.slice(Math.max(0, m.index - 20), m.index))) continue;
    let i = m.index + m[0].length;
    for (let depth = 1; i < source.length && depth; i++) {
      if (source[i] === "(") depth++;
      else if (source[i] === ")") depth--;
    }
    const call = source.slice(m.index, i);
    if (call.includes("{") && !/\bkind\b|\.\.\./.test(call)) count++;
  }
  return count;
}

describe("одна дверь для сообщений помощницы по её почину", () => {
  const actual: Record<string, number> = Object.fromEntries(
    files(SRC)
      .map((p) => [rel(p), telegramSendCalls(fs.readFileSync(p, "utf8"), rel(p))] as const)
      .filter(([file, n]) => n > 0 && file !== "telegram/api.ts"),
  );

  it("прямые отправки в Telegram — ровно те, что в списке, с причиной", () => {
    const unexpected = Object.entries(actual)
      .filter(([file, n]) => DIRECT_TELEGRAM_SENDS[file]?.calls !== n)
      .map(([file, n]) => `${file}: ${n} (в списке ${DIRECT_TELEGRAM_SENDS[file]?.calls ?? "нет"})`);
    expect(unexpected, "Шлёте сотруднику по своему почину — через telegram/staffNotice.ts::sendStaffNotice; иначе — запись с причиной").toEqual([]);
  });

  it("устаревших записей в списке нет", () => {
    const stale = Object.keys(DIRECT_TELEGRAM_SENDS).filter((file) => !(file in actual));
    expect(stale).toEqual([]);
  });

  it("сторож видит отправку и через переменную, и через псевдоним (проверка самого сторожа)", () => {
    const planted = `import { sendMessage as tg } from "../telegram/api.js";\nsendMontageCopies(id, "x", (chatId) => tg(chatId, "a"));`;
    expect(telegramSendCalls(planted, "lib/x.ts")).toBe(1);
  });

  it("push CRM без вида — не больше, чем было (число только убывает)", () => {
    const total = files(SRC).reduce((sum, p) => sum + pushCallsWithoutKind(fs.readFileSync(p, "utf8")), 0);
    expect(total).toBeLessThanOrEqual(PUSH_WITHOUT_KIND_BASELINE);
  });

  it("счётчик ловит вызов без вида и пропускает с видом (проверка самого сторожа)", () => {
    expect(pushCallsWithoutKind(`sendPushToAgent(id, { title: "a", body: "b" })`)).toBe(1);
    expect(pushCallsWithoutKind(`sendPushToAgent(id, { kind: "task", title: "a", body: "b" })`)).toBe(0);
    expect(pushCallsWithoutKind(`sendPushToAgents(ids, payload)`)).toBe(0);
  });
});
