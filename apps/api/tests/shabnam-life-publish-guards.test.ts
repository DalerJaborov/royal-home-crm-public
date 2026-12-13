import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  addressesAbsentPerson, autonomousTextBlock, claimsUnperformedAction, copiesOthers, doorTextBlock, hasServiceText, opensLikeReply,
  type AutonomousTextContext,
} from "../src/lib/shabnamLife/publishGuards.js";
import { sanitizeLiveReply } from "../src/telegram/assistantGroupLive.js";

// Баг 30.11.2026, 10:50: самостоятельное сообщение «жизни» ответило на просьбу двухдневной давности («Далер ака,
// дуруст. Отправила в рабочий чат напоминание и 10-й урок по CRM»), хотя ничего не отправляла, и пересказало урок и
// напоминание коллеги. Каждая проверка здесь проверена нарочной поломкой: убери правило — тест краснеет.

const SCREEN_1 = "Далер ака, дуруст. Отправила в рабочий чат напоминание и 10-й урок по CRM.";
const SCREEN_2 = "Друзья, первой фотографией объект загружается на сайт и в обложку, поэтому система автоматически берет самую первую снимку из карточки. 👍 Напоминаю: перед сохранением всегда перетаскивайте лучшее фото фасада или гостиной на первое место";
const NOZA_REMINDER = "Напоминание по CRM: первое фото объекта загружается на сайт и становится обложкой, система автоматически берёт самое первое фото из карточки. Перед сохранением перетащите лучшее фото фасада или гостиной на первое место.";

const ctx = (over: Partial<AutonomousTextContext> = {}): AutonomousTextContext => ({
  othersTexts: [NOZA_REMINDER], freshAuthorNames: ["Ноза"], knownNames: ["Далер", "Ноза", "Фаридун", "Тимур"], ...over,
});

describe("класс 1: утверждение действия без инструмента", () => {
  it("фраза со скрина блокируется", () => {
    expect(claimsUnperformedAction(SCREEN_1)).toBe("Отправила");
    expect(autonomousTextBlock(SCREEN_1, ctx())).toMatch(/^action-claim/u);
  });
  it.each([
    "Записала себе, чтобы не забыть", "Всё поменяла, как просили", "Я уже сделала подборку", "Напомнила всем про показ",
    "Исправила карточку, посмотрите", "Загрузила фото в объект", "Фиристодам ба гурӯҳ", "Иваз кардам ва сабт кардам",
  ])("«%s» — ложное действие", (text) => {
    expect(claimsUnperformedAction(text)).not.toBeNull();
  });
  it.each([
    "Ноза отправила напоминание, как здорово", "Рада, что команда закрыла сделку", "Сегодня закрыли сделку, ура!",
    "Какая красивая квартира в Сино", "Поняла, что вы устали, держитесь 😊", "Хочу отправить вам хорошее настроение",
  ])("«%s» — обычная речь, проходит", (text) => {
    expect(claimsUnperformedAction(text)).toBeNull();
  });
  it("двери группы жизнь тоже не пропускает: последняя линия", () => {
    expect(doorTextBlock("life_text", SCREEN_1)).toBe("action-claim");
    expect(doorTextBlock("life_voice", "Записала для вас напоминание")).toBe("action-claim");
    // Не жизнь (поздравление) проверяется только на служебный текст.
    expect(doorTextBlock("birthday", "Поздравила Фаридуна")).toBeNull();
  });
  it("живая беседа (assistantGroupLive) тоже не говорит «отправила»", () => {
    expect(sanitizeLiveReply("Отправила напоминание в чат")).toBeNull();
    expect(sanitizeLiveReply("Хорошего вечера, друзья 😊")).not.toBeNull();
  });
});

describe("класс 3: пересказ чужого и повтор коллеги", () => {
  it("пересказ напоминания Нозы (текст со скрина) блокируется", () => {
    expect(copiesOthers(SCREEN_2, [NOZA_REMINDER])).not.toBeNull();
    expect(autonomousTextBlock(SCREEN_2, ctx())).toBe("copies-others");
  });
  it("близкая копия слово в слово ловится, другая тема проходит", () => {
    expect(copiesOthers(NOZA_REMINDER, [NOZA_REMINDER])).not.toBeNull();
    expect(copiesOthers("Сегодня в Сино показали две квартиры, клиенты остались довольны видом из окна", [NOZA_REMINDER])).toBeNull();
  });
  it("короткие чужие реплики не считаются поводом для «повтора»", () => {
    expect(copiesOthers("Доброе утро, друзья, как у вас настроение с утра?", ["Доброе утро"])).toBeNull();
  });
});

describe("класс 4: служебное в публикуемом тексте", () => {
  it.each([
    "Всем привет!\n\nПочему: хотела порадовать команду", "action=say form=text", "Тема: обложки\nНастроение: бодрое",
    "(промолчу, пока не нужно)", "Порыв написать пришёл утром", "Я решила, что стоит напомнить про фото",
  ])("«%s» — служебное", (text) => {
    expect(hasServiceText(text)).toBe(true);
  });
  it("обычная речь не считается служебной", () => {
    expect(hasServiceText("Сегодня тема дня — хорошее настроение, друзья")).toBe(false);
    expect(doorTextBlock("birthday", "С днём рождения!\nПочему: потому что")).toBe("service-text");
  });
});

describe("класс 5: ответ человеку в общем канале, как в личке", () => {
  it("«Далер ака, дуруст» без его свежего сообщения — блок", () => {
    expect(addressesAbsentPerson(SCREEN_1, ["Ноза"], ["Далер", "Ноза"])).toBe("Далер");
    expect(opensLikeReply(SCREEN_1)).toBe(true);
    expect(opensLikeReply("Хорошо, сделаю")).toBe(true);
  });
  it("обращение к тому, кто писал только что, и ко всей группе — можно", () => {
    expect(addressesAbsentPerson("Ноза, красиво вы это придумали 😊", ["Ноза"], ["Далер", "Ноза"])).toBeNull();
    expect(addressesAbsentPerson("Друзья, как вам сегодняшний день?", [], ["Далер"])).toBeNull();
    expect(addressesAbsentPerson("Дустон, кто как на выходных?", [], ["Далер"])).toBeNull();
  });
  it("не имя: «Кстати,» и «Сегодня,» — не обращение", () => {
    expect(addressesAbsentPerson("Кстати, солнце сегодня красивое", [], ["Далер"])).toBeNull();
    expect(addressesAbsentPerson("Сегодня, кажется, будет жарко", [], ["Далер"])).toBeNull();
  });
  it("«-ака» после имени — обращение, даже если имени нет в списке", () => {
    expect(addressesAbsentPerson("Рустам ака, как дела?", [], [])).toBe("Рустам");
  });
});

describe("класс 2 и сторож CI: утверждение действия без инструмента в самостоятельных сообщениях", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = (rel: string) => readFileSync(join(here, "..", "src", rel), "utf8");

  it("wake.ts проверяет и текст, и подписи мема перед дверью", () => {
    const wake = src("lib/shabnamLife/wake.ts");
    expect(wake.match(/autonomousTextBlock\(/gu)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(wake.indexOf("autonomousTextBlock(")).toBeLessThan(wake.indexOf("postToTeamGroup({"));
  });
  it("дверь группы проверяет текст сама", () => {
    expect(src("lib/shabnamRoles/groupDoor.ts")).toContain("doorTextBlock(");
  });
  it("ни один новый вызывающий не пишет в группу команды мимо проверенных мест", () => {
    // Список согласованных вызывающих postToTeamGroup. Добавил нового — добавь проверку текста и допиши сюда.
    const allowed = new Set(["lib/shabnamLife/wake.ts", "lib/shabnamRoles/celebrate.ts", "lib/shabnamRoles/dailyTip.ts", "lib/shabnamRoles/groupDoor.ts"]);
    const root = join(here, "..", "src");
    const walk = (dir: string): string[] =>
      readdirSyncSafe(dir).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
    const callers = walk(root).filter((f) => /postToTeamGroup\(/u.test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length + 1).replace(/\\/gu, "/"));
    expect(callers.filter((f) => !allowed.has(f))).toEqual([]);
  });
  it("совет дня проверяет текст до двери (утверждение действия, цифры, телефон)", () => {
    const tip = src("lib/shabnamRoles/dailyTip.ts");
    expect(tip).toContain("claimsUnperformedAction(");
    expect(tip.indexOf("checkDailyTipText(out.tip")).toBeLessThan(tip.indexOf("postToTeamGroup({"));
  });
  it("промпт Шабнам больше не приводит «отправила» как образец фразы", () => {
    const persona = src("ai/assistant/personaStyle.ts");
    expect(persona).not.toContain("поняла, нашла, отправила");
    expect(persona).toContain("только если инструмент в этом же ходе вернул успех");
  });
  it("инструкция жизни запрещает ответы на просьбы из ленты и «сделала»", () => {
    const wake = src("lib/shabnamLife/wake.ts");
    expect(wake).toContain("Просьбы в ленте уже обработаны");
    expect(wake).toContain("никогда не пиши, что ты что-то сделала");
  });
});

import { readdirSync, type Dirent } from "node:fs";
function readdirSyncSafe(dir: string): Dirent[] {
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.name !== "generated" && e.name !== "node_modules");
}

// Класс 2 (личная переписка не попадает в группу): «жизнь» читает ТОЛЬКО память группы. Если эти файлы начнут тянуть
// личные беседы, действия помощника или журнал аудита, тест краснеет — личное тогда утекло бы в общий чат.
describe("класс 2: личная переписка не попадает в публикацию группы", () => {
  const here2 = dirname(fileURLToPath(import.meta.url));
  const life = (name: string) => readFileSync(join(here2, "..", "src", "lib", "shabnamLife", name), "utf8");
  it.each(["wake.ts", "feed.ts", "memory.ts", "dream.ts", "publishGuards.ts"])("%s не читает личные переписки и действия помощника", (file) => {
    const text = life(file);
    for (const forbidden of ["assistantPrivate", "assistantAction.", "aiAssistantAudit", "privateChatId", "assistantPrivateHuman"]) {
      expect(text).not.toContain(forbidden);
    }
  });
  it("лента и память привязаны к одной группе (groupChatId / chatId), а не ко всем чатам", () => {
    expect(life("feed.ts")).toContain("groupChatId: chatId");
    expect(life("memory.ts")).toContain("where: { chatId");
  });
});
