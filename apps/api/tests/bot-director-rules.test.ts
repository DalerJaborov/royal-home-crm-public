import { describe, expect, it, vi } from "vitest";
import { OPERATOR_PHRASE_KEYS, OPERATOR_PHRASES, renderOperatorReply, renderOperatorStep, type OperatorStepOut } from "../src/ai/operator/index.js";
import {
  applyDirectorRules,
  buildDirectorRuleControls,
  checkDirectorRuleControls,
  checkDirectorRuleText,
  DIRECTOR_SILENCE_ALLOWED,
  DIRECTOR_STEP_LABELS,
  informalImperativeRu,
  recognizeBotLine,
  renderDirectorTemplate,
  renderReplyWithRules,
  sampleStep,
  stepsFromBotText,
  type ActiveDirectorRule,
} from "../src/lib/botDirectorRules.js";
import { operatorServerLine } from "../src/ai/operator/phrases.js";
import { leadOnlyPlanAvoidingShieldRepeat } from "../src/lib/leadOnlyShieldRepeat.js";
import { BOT_CORE_RULES } from "../src/ai/leadQualifier.js";
import { CUSTOMER_AGENT_SYSTEM } from "../src/ai/customerAgentPrompt.js";

/**
 * ПОПРАВКИ ДИРЕКТОРА К СЛОВАМ БОТА (28.11.2026, docs/bot-director-control.md) — механизм без базы.
 * Сторожит: плохой текст не проходит; без поправок ответ побайтно прежний; поправка меняет только свой шаг; копия
 * подстановок совпадает с phrases.ts; контрольные примеры и узнавание шага по тексту.
 */

const rule = (over: Partial<ActiveDirectorRule> & Pick<ActiveDirectorRule, "stepKey">): ActiveDirectorRule => ({
  id: `r-${over.stepKey}`, number: 7, mode: "replace", textRu: null, textTg: null, ...over,
});
const step = (key: OperatorStepOut["key"], vars: OperatorStepOut["vars"] = {}, variant = 0): OperatorStepOut => ({ key, vars, variant });

describe("проверка текста поправки — одна дверь", () => {
  it("текст коллег для продавца проходит, если комиссия — подстановкой", () => {
    const ok = checkDirectorRuleText({ stepKey: "seller_intro", mode: "replace",
      textRu: "Поможем с продажей, комиссия агентства {percent}%.", textTg: "Дар фурӯш кӯмак мекунем, комиссияи агентӣ {percent}%." });
    expect(ok).toMatchObject({ ok: true, stepKey: "seller_intro", mode: "replace" });
  });

  it("цифра комиссии руками вместо подстановки — отказ с понятной причиной", () => {
    const bad = checkDirectorRuleText({ stepKey: "seller_intro", mode: "replace",
      textRu: "Поможем с продажей, комиссия агентства 2%.", textTg: "Дар фурӯш кӯмак мекунем, комиссияи агентӣ 2%." });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.problems.join(" ")).toContain("{percent}");
  });

  const cases: Array<[string, Parameters<typeof checkDirectorRuleText>[0], string]> = [
    ["тире", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо — агент снимет сам.", textTg: "Ташаккур, агент худаш мегирад." }, "тире"],
    ["смайлик", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо 🙂", textTg: "Ташаккур." }, "смайлики"],
    ["на «ты»", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо тебе.", textTg: "Ташаккур." }, "«вы»"],
    ["на «ту»", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо вам.", textTg: "Ташаккур ба ту." }, "«шумо»"],
    ["согласие в начале", { stepKey: "photo_ack", mode: "replace", textRu: "Хорошо, спасибо.", textTg: "Ташаккур." }, "согласие"],
    ["Рудаки", { stepKey: "where_work", mode: "replace", textRu: "Работаем в Душанбе и Рудаки.", textTg: "Дар Душанбе кор мекунем." }, "Рудаки"],
    ["вопрос там, где его нет", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо, пришлёте ещё?", textTg: "Ташаккур." }, "«?» нельзя"],
    ["вопрос о роли без «?»", { stepKey: "ask_role", mode: "replace", textRu: "Скажите, вы покупаете или продаёте.", textTg: "Шумо мехаред ё мефурӯшед?" }, "знак «?» нужен"],
    ["три предложения", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо. Получили. Агент снимет сам.", textTg: "Ташаккур." }, "больше двух"],
    ["перевода нет", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо.", textTg: "Спасибо." }, "перевод"],
    ["пустой таджикский", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо.", textTg: "" }, "Таджикский текст пустой"],
    ["чужая подстановка", { stepKey: "photo_ack", mode: "replace", textRu: "Спасибо, объект №{id}.", textTg: "Ташаккур." }, "{id}"],
    ["строка заявки без обещания связи", { stepKey: "lead_known_phone", mode: "replace", textRu: "Спасибо за номер.", textTg: "Ташаккур барои рақам." }, "сторож заявок"],
    ["обещание звонка там, где заявки нет", { stepKey: "role_details_buyer", mode: "replace",
      textRu: "Агент вам перезвонит.", textTg: "Агент ба шумо занг мезанад." }, "нельзя"],
    ["неизвестный шаг", { stepKey: "no_such_step", mode: "replace", textRu: "Да.", textTg: "Ҳа." }, "нет"],
    ["служебная строка", { stepKey: "reviewer_reset", mode: "replace", textRu: "Сброс.", textTg: "Тоза." }, "служебную"],
    ["тишина вместо нужного шага", { stepKey: "ask_phone", mode: "silence" }, "Промолчать можно только"],
  ];
  for (const [name, input, needle] of cases) {
    it(`отказ: ${name}`, () => {
      const result = checkDirectorRuleText(input);
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(needle);
    });
  }

  it("тишина разрешена только вежливым мелочам и не несёт текста", () => {
    for (const key of DIRECTOR_SILENCE_ALLOWED) {
      expect(checkDirectorRuleText({ stepKey: key, mode: "silence", textRu: "x", textTg: "y" })).toEqual({ ok: true, stepKey: key, mode: "silence", textRu: null, textTg: null });
    }
  });

  it("у каждого шага есть подпись простыми словами", () => {
    for (const key of OPERATOR_PHRASE_KEYS) expect(DIRECTOR_STEP_LABELS[key]?.length, key).toBeGreaterThan(3);
  });

  // Ревью #525, п.3: повелительное «ты» без местоимения, редкие формы «твой», цифры и ссылки руками проходили.
  const photo = (textRu: string, textTg = "Ташаккур, аксро агент мегирад.") => checkDirectorRuleText({ stepKey: "photo_ack", mode: "replace", textRu, textTg });
  const holes: Array<[string, ReturnType<typeof photo>, string]> = [
    ["«Отправь» (список слов бота)", photo("Спасибо, отправь ещё одно фото."), "«вы»"],
    ["«Напиши»", photo("Спасибо. Напиши, что ещё важно."), "«вы»"],
    ["«Позвони»", photo("Спасибо, позвони агенту сам."), "«вы»"],
    ["«Сохрани» — нет в списке, ловит форма", photo("Спасибо, сохрани фото у себя."), "«сохрани»"],
    ["«Глянь» после «пожалуйста»", photo("Спасибо, пожалуйста глянь ещё раз."), "«вы»"],
    ["«Попробуй» — нет в списке, форма «-уй»", photo("Спасибо. Попробуй снять ещё раз."), "«попробуй»"],
    ["«хочешь» — общий список бота (глагол «-ешь»)", photo("Спасибо, если хочешь, пришлите ещё."), "«хочешь»"],
    ["«твою»", photo("Спасибо за твою фотографию."), "«вы»"],
    ["«твоим»", photo("Спасибо, агент займётся твоим фото."), "«вы»"],
    ["«твоими»", photo("Спасибо за фото с твоими пожеланиями."), "«вы»"],
    ["«тобою»", photo("Спасибо, агент свяжется с тобою позже."), "«вы»"],
    ["«твоём»", photo("Спасибо, всё о твоём доме передам."), "«вы»"],
    ["«бигӯ» по-таджикски", photo("Спасибо, фото получили.", "Ташаккур, бигӯ боз чӣ лозим."), "«шумо»"],
    ["телефон руками", photo("Спасибо, звоните 900 00 00 00."), "цифры руками"],
    ["цифра руками", photo("Спасибо, агент снимет 5 фото."), "цифры руками"],
    ["ссылка t.me", photo("Спасибо, пишите в t.me/somebody."), "ссылки"],
    ["@ник", photo("Спасибо, пишите @royal_home_tj."), "ссылки"],
    ["сайт", photo("Спасибо, смотрите на royalhome.tj."), "ссылки"],
    ["https", photo("Спасибо, смотрите https://example.com/x."), "ссылки"],
  ];
  for (const [name, result, needle] of holes) {
    it(`отказ: ${name}`, () => {
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.problems.join(" ")).toContain(needle);
    });
  }

  it("вежливый текст «на вы» проходит: «-те», прошедшее «-ли», существительные той же формы", () => {
    for (const text of ["Спасибо, получили. Агент посмотрит и всё учтёт.", "Спасибо, записали, если удобно, пришлите ещё.",
      "Спасибо, ваши фото получили.", "Спасибо, площадь и мебель агент посмотрит сам.", "Спасибо, теперь агент всё видит.",
      "Спасибо, люди часто так делают.", "Спасибо, подробности агент уточнит сам.", "Спасибо, сейчас передам."]) {
      const result = photo(text);
      expect(result.ok, `${text}: ${result.ok ? "" : result.problems.join(" ")}`).toBe(true);
    }
  });

  it("ни одна вшитая фраза бота не похожа на «ты» по общему правилу", () => {
    for (const key of OPERATOR_PHRASE_KEYS) {
      for (const text of OPERATOR_PHRASES[key].ru) expect(informalImperativeRu(text), `${key}: ${text}`).toBeNull();
    }
  });

  it("вшитые фразы, поданные поправкой, не получают отказа «на ты», «цифры» или «ссылки» (оба языка, все варианты)", () => {
    for (const key of OPERATOR_PHRASE_KEYS) {
      if (key === "reviewer_reset") continue;
      OPERATOR_PHRASES[key].ru.forEach((textRu, i) => {
        const textTg = OPERATOR_PHRASES[key].tg[i] ?? OPERATOR_PHRASES[key].tg[0]!;
        const result = checkDirectorRuleText({ stepKey: key, mode: "replace", textRu, textTg });
        const ours = result.ok ? [] : result.problems.filter(p => /«вы»|«шумо»|цифры руками|ссылки/u.test(p));
        expect(ours, `${key}/${i}`).toEqual([]);
      });
    }
  });

  it("цифры и ссылки, которые уже есть во вшитой фразе шага, не считаются набранными руками", () => {
    // Подстановки ({percent}) не цифры; цифры самой вшитой фразы — разрешены.
    const withDigits = OPERATOR_PHRASE_KEYS.find(key => [...OPERATOR_PHRASES[key].ru].some(text => /\d/u.test(text.replace(/\{\w+\}/gu, ""))));
    if (withDigits) {
      const own = OPERATOR_PHRASES[withDigits].ru.find(text => /\d/u.test(text.replace(/\{\w+\}/gu, "")))!;
      const result = checkDirectorRuleText({ stepKey: withDigits, mode: "replace", textRu: own, textTg: OPERATOR_PHRASES[withDigits].tg[0] });
      expect(result.ok ? [] : result.problems.filter(p => p.includes("цифры руками"))).toEqual([]);
    }
  });
});

describe("копия подстановок совпадает с phrases.ts побайтно", () => {
  it("каждый шаг, каждый язык и вариант: свой шаблон через поправку = renderOperatorStep", () => {
    for (const key of OPERATOR_PHRASE_KEYS) {
      for (const language of ["ru", "tg"] as const) {
        OPERATOR_PHRASES[key][language].forEach((template, variant) => {
          const s = { ...sampleStep(key, language), variant };
          expect(renderDirectorTemplate(template, s, language), `${key}/${language}/${variant}`).toBe(renderOperatorStep(s, language));
        });
      }
    }
  });

  it("подстановка {missing} и {where} — словами языка", () => {
    const s = step("lead_and_details_missing", { missing: ["rooms", "budget"] });
    expect(renderDirectorTemplate("Напишите {missing}.", s, "tg")).toBe("Напишите чанд ҳуҷра ва то чанд пул.");
    expect(renderDirectorTemplate("Напишем {where}.", step("lead_text_only", { where: "WHATSAPP" }), "ru")).toBe("Напишем в WhatsApp.");
  });
});

describe("применение к ходу", () => {
  const turn = (steps: OperatorStepOut[], language: "ru" | "tg" = "ru", text?: string) => {
    const rendered = renderOperatorReply(steps, language);
    return { text: text ?? rendered, parts: steps.map(s => renderOperatorStep(s, language)), steps, language };
  };

  it("без поправок и без задетых шагов ответ прежний побайтно (и «своими словами» тоже)", () => {
    const own = turn([step("greet"), step("ask_role")], "ru", "Здравствуйте! Вы покупаете или продаёте квартиру?");
    expect(applyDirectorRules(own, [])).toEqual({ text: own.text, parts: own.parts, applied: [], changed: false });
    expect(applyDirectorRules(own, [rule({ stepKey: "photo_ack", textRu: "Спасибо.", textTg: "Ташаккур." })]))
      .toMatchObject({ text: own.text, changed: false });
  });

  it("поправка меняет только свой шаг, соседний остаётся обычной фразой", () => {
    const t = turn([step("seller_intro", { percent: 2 }), step("role_details_seller")]);
    // Текст поправки нарочно отличается от вшитой фразы (с #524 вшитая — дословно текст коллег).
    const out = applyDirectorRules(t, [rule({ stepKey: "seller_intro", textRu: "Продадим вашу квартиру, комиссия агентства {percent}%.",
      textTg: "Хонаатонро мефурӯшем, комиссияи агентӣ {percent}%." })]);
    expect(out.changed).toBe(true);
    expect(out.applied).toEqual([7]);
    expect(out.text).toBe(`Продадим вашу квартиру, комиссия агентства 2%. ${renderOperatorStep(step("role_details_seller"), "ru")}`);
  });

  it("поправка, совпавшая со вшитой фразой, ответ не меняет", () => {
    const t = turn([step("seller_intro", { percent: 2 })]);
    const same = rule({ stepKey: "seller_intro", textRu: renderOperatorStep(step("seller_intro", { percent: "{percent}" }), "ru"),
      textTg: renderOperatorStep(step("seller_intro", { percent: "{percent}" }), "tg") });
    expect(applyDirectorRules(t, [same])).toMatchObject({ changed: false, text: t.text });
  });

  it("таджикский ход берёт таджикский текст поправки", () => {
    const t = turn([step("photo_ack")], "tg");
    const out = applyDirectorRules(t, [rule({ stepKey: "photo_ack", textRu: "Спасибо.", textTg: "Раҳмат, агент худаш аксбардорӣ мекунад." })]);
    expect(out.text).toBe("Раҳмат, агент худаш аксбардорӣ мекунад.");
  });

  it("тишина вместо единственного шага — бот молчит; приветствие одно не считается ответом", () => {
    const silence = [rule({ stepKey: "photo_ack", mode: "silence" })];
    expect(applyDirectorRules(turn([step("photo_ack")]), silence)).toMatchObject({ text: null, changed: true });
    expect(applyDirectorRules(turn([step("greet"), step("photo_ack")]), silence)).toMatchObject({ text: null, changed: true });
    expect(applyDirectorRules(turn([step("photo_ack"), step("ask_role")]), silence).text).toBe(renderOperatorStep(step("ask_role"), "ru"));
  });

  it("подстановки нет в ходе — обычная фраза и сигнал, а не «{price}» клиенту", () => {
    // Проверка текста такую поправку не пропустит; здесь — на случай, если код перестал давать переменную шагу.
    const fallback = vi.fn();
    const r = rule({ stepKey: "photo_ack", textRu: "Спасибо, объект №{id}.", textTg: "Ташаккур, объекти №{id}." });
    const out = applyDirectorRules(turn([step("photo_ack")]), [r], [], fallback);
    expect(fallback).toHaveBeenCalledWith(r);
    expect(out.text).toBe(renderOperatorStep(step("photo_ack"), "ru"));
    expect(out.text).not.toContain("{");
  });

  it("поправка, звучавшая в последних ответах, не повторяется: другой вариант — вшитая фраза шага", () => {
    const r = rule({ stepKey: "photo_ack", textRu: "Спасибо, фото снимет агент.", textTg: "Ташаккур, аксро агент мегирад." });
    const out = applyDirectorRules(turn([step("photo_ack"), step("ask_role")]), [r], ["Спасибо, фото снимет агент."]);
    expect(out.text).toBe(`${renderOperatorStep(step("photo_ack"), "ru")} ${renderOperatorStep(step("ask_role"), "ru")}`);
    expect(out.staffSignal).toBeUndefined();
  });

  // Ревью #525, п.1: клиент не дал номер, следующий ход снова «просьба номера» — раньше строка поправки выпадала, и бот
  // молчал без сигнала человеку (тишина считалась намеренной).
  describe("просьба номера дважды подряд", () => {
    const askPhone = rule({ stepKey: "ask_phone", textRu: "Чтобы агент позвонил, оставьте, пожалуйста, ваш номер телефона.",
      textTg: "Барои занги агент, рақами телефонатонро нависед." });
    const said = ["Чтобы агент позвонил, оставьте, пожалуйста, ваш номер телефона."];

    it("второй раз — не тишина: вшитая просьба номера (как другой вариант у оператора)", () => {
      const out = applyDirectorRules(turn([step("ask_phone")]), [askPhone], said);
      expect(out.text).toBe(renderOperatorStep(step("ask_phone"), "ru"));
      expect(out.staffSignal).toBeUndefined();
    });

    it("звучали и поправка, и все вшитые варианты — тишина С сигналом человеку «повтор»", () => {
      const all = [...said, ...OPERATOR_PHRASES.ask_phone.ru].join(" ");
      const out = applyDirectorRules(turn([step("ask_phone")]), [askPhone], [all]);
      expect(out).toMatchObject({ text: null, staffSignal: "repeat_question" });
    });

    it("по поправке «промолчать» тишина намеренная — сигнала нет", () => {
      const out = applyDirectorRules(turn([step("photo_ack")]), [rule({ stepKey: "photo_ack", mode: "silence" })], said);
      expect(out.text).toBeNull();
      expect(out.staffSignal).toBeUndefined();
    });

    it("ход с заявкой не глушится никогда: строка поправки звучит и повтором", () => {
      const lead = rule({ stepKey: "lead_known_phone", textRu: "Спасибо, агент позвонит вам на этот номер WhatsApp.",
        textTg: "Ташаккур, агент ба ҳамин рақами WhatsApp занг мезанад." });
      const out = applyDirectorRules({ ...turn([step("lead_known_phone")]), actions: [{ type: "accept_lead" }] }, [lead],
        ["Спасибо, агент позвонит вам на этот номер WhatsApp."]);
      expect(out.text).toBe("Спасибо, агент позвонит вам на этот номер WhatsApp.");
      expect(out.staffSignal).toBeUndefined();
    });
  });
});

describe("память бота узнаёт строки поправок (ревью #525, п.2)", () => {
  it("строка поправки — слова сервера только вместе с текстами поправок, подстановки как у фраз оператора", () => {
    const template = "Подскажите, в каком районе ищете и сколько комнат нужно, объект №{id} уже передал агенту?";
    const said = "Подскажите, в каком районе ищете и сколько комнат нужно, объект №217 уже передал агенту?";
    expect(operatorServerLine(said)).toBe(false);
    expect(operatorServerLine(said, [template])).toBe(true);
    // Вместе со вшитой фразой в одной строке ответа.
    expect(operatorServerLine(`${renderOperatorStep(step("photo_ack"), "ru")} ${said}`, [template])).toBe(true);
    // Чужой текст текстами поправок не становится словами сервера.
    expect(operatorServerLine("Наш секретный номер для вас: позвоните сюда.", [template])).toBe(false);
  });
});

describe("щит повтора перебирает варианты уже с поправками", () => {
  it("кандидаты несут текст поправки, а не вшитую фразу", async () => {
    const r = rule({ stepKey: "photo_ack", textRu: "Спасибо, фото снимет агент.", textTg: "Ташаккур, аксро агент мегирад." });
    const steps = [step("photo_ack"), step("ask_role")];
    const text = renderReplyWithRules(steps, "ru", [r]);
    const seen: string[][] = [];
    const plan = await leadOnlyPlanAvoidingShieldRepeat({ text, intakes: [], baseUpdatedAt: null, directorRules: [r],
      operator: { steps, language: "ru" } as never }, async texts => { seen.push(texts); return new Set([text]); });
    expect(seen[0]!.slice(1).every(candidate => candidate.startsWith("Спасибо, фото снимет агент."))).toBe(true);
    expect(plan.text).toContain("Спасибо, фото снимет агент.");
    expect(plan.text).not.toBe(text);
  });
});

describe("узнать шаг по тексту бота и контрольные примеры", () => {
  it("фраза оператора узнаётся с ключом, поправка — с номером, чужой текст — нет", () => {
    const greet = recognizeBotLine("Здравствуйте! Вы хотите купить или продать недвижимость?");
    expect(greet.covered).toBe(true);
    expect(greet.lines.map(l => l.key)).toEqual(["greet", "ask_role"]);
    const price = recognizeBotLine("Это объект №217, цена 235 000 USD.");
    expect(price.lines[0]!.key).toBe("property_price");
    const own = recognizeBotLine("Мо бо камоли майл ба шумо кӯмак мерасонем ва ҳамаи шартҳоро мефаҳмонем.");
    expect(own.covered).toBe(false);
    const ruled = recognizeBotLine("Раҳмат, агент худаш аксбардорӣ мекунад.", [{ number: 3, stepKey: "photo_ack", textRu: "Спасибо.", textTg: "Раҳмат, агент худаш аксбардорӣ мекунад." }]);
    expect(ruled.lines[0]).toMatchObject({ key: "photo_ack", ruleNumber: 3, language: "tg" });
  });

  it("ход из переписки восстанавливается только без подстановок", () => {
    expect(stepsFromBotText("Ташаккур, акс ва видеоро мутахассис худаш мегирад.")).toEqual({ language: "tg", steps: [{ key: "photo_ack", vars: {}, variant: 0 }] });
    expect(stepsFromBotText("Это объект №217, цена 235 000 USD.")).toBeNull();
  });

  it("контрольные примеры сходятся с текущим кодом и расходятся, если текст стал другим", () => {
    const r = rule({ stepKey: "photo_ack", textRu: "Спасибо, фото снимет агент.", textTg: "Ташаккур, аксро агент мегирад." });
    const controls = buildDirectorRuleControls(r, stepsFromBotText("Спасибо, фото и видео специалист снимет сам. Вы хотите купить или продать недвижимость?"));
    expect(controls).toHaveLength(3);
    expect(checkDirectorRuleControls(r, JSON.parse(JSON.stringify(controls)))).toEqual({ total: 3, ok: 3, diverged: [] });
    const changed = checkDirectorRuleControls({ ...r, textRu: "Другое." }, controls);
    expect(changed.ok).toBe(1); // русский пример и ход из переписки (русский) разошлись, таджикский — нет
    expect(changed.diverged.join(" ")).toContain("Другое.");
  });
});

describe("вшитые правила бота не тронуты", () => {
  it("поправки не подмешиваются в промт модели", () => {
    for (const prompt of [BOT_CORE_RULES, CUSTOMER_AGENT_SYSTEM]) {
      expect(prompt).not.toMatch(/поправк[аи] директора|BotDirectorRule/iu);
    }
  });
});
