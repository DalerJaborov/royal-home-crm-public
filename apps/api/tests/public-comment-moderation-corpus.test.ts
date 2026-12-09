/**
 * Корпус модерации комментариев на ЖИВЫХ текстах аудита 25.11–09.12
 * (D:\TASKS-2026-12-09\audit\comments-audit.md, разделы A1–A5, B4) — решение владельца 09.12.2026.
 *
 * Сторож: у каждой категории плана есть хотя бы один положительный пример. Новая категория без
 * примера, или детектор, переставший узнавать свой пример, краснит этот файл. Сторож проверен
 * внесением поломки: последний тест подсовывает нарочно сломанный детектор и ждёт красного.
 */
import { describe, expect, it } from "vitest";
import {
  CUSTOMER_PUBLIC_MODERATION_CATEGORIES,
  customerPublicModerationPlan,
  type CustomerPublicModerationCategory,
  type CustomerPublicModerationPlan,
} from "../src/lib/customerPublicModerationPolicy.js";
import { competitorContact, detectSellerOffer, detectSmear, looseMobileNumbers } from "../src/lib/publicCommentAbuse.js";
import { corroboratedModelHide } from "../src/lib/customerPublicModeration.js";

const ON = { smear: true };
const OFF = { smear: false };

/** [аудит id, текст, ожидаемая категория, ожидаемые шаги]. */
const POSITIVE: Array<[string, string, CustomerPublicModerationCategory, readonly string[]]> = [
  // A5: клевета «я из этой махалли, они врут, ради бога не рискуйте» — главный случай владельца.
  ["dbde5648", "Ман духтари махала ободкоронам инами сохтумон ай 2023 ховай дуруг меген бахудо рисковать накунен", "smear", ["hide"]],
  ["dbde5648/audit-spelling", "Ман духтари махала ободкоронам инами сохтумон ай 2023 ховай дуруг меган бахудо рисковать накунен", "smear", ["hide"]],
  ["1f256373", "Шумо машеннико ҳастед. Барои пулкоркунии худтон кор мекунед. Ин кумак нест ин қаллоби аст. Апаҷон, мардумфиреби меган ин корҳоро. Баракс бо ин коратон аҳволи мардумро душвор мекунед. Нарх боло меравад, ниёмандон ҷавонон азоб мешашанд хона харида наметонанд. Вақте ки яшумо дар болои нархи хона хизматрасони гуфта пул мегиред.", "smear", ["hide"]],
  ["6fde822d", "Домой туфтара реклама мекна, кали орзу кучодай холашка.", "smear", ["hide"]],
  // Близнецы: русский, латиница, предостережение с увод к конкуренту и с чужим номером.
  ["twin-ru", "Не покупайте у них, обманщики, я живу рядом", "smear", ["hide"]],
  ["twin-latin", "Ular durug megan, ehtiyot shaved", "smear", ["hide"]],
  ["twin-contact", "Они врут, не рискуйте, лучше к Ахмаду обращайтесь 927001122", "smear", ["hide", "delete"]],
  // A1: реклама чужих площадок и услуг.
  ["fef566aa", "📢 РЕКЛАМА РОЙГОН 🏡 Хона иҷора/фурӯш 👷 Кор ё коргар меҷӯед? 📣 Хизматрасонӣ ё мол доред? 📩 Ба WhatsApp муроҷиат кунед. ☎️ +992 000 000 106", "foreign_ad", ["hide", "delete"]],
  ["1b771131", "💃🏻 МЕХОҲЕД СОҲИБИ ДАРОМАД ШАВЕД? 💸 🏡📱 Мехоҳед аз хона нишаста, тавассути телефон кор кунед ва даромади иловагӣ ба даст оред? 🌷 Пас, ба дастаи лонгрич ҳамроҳ шавед!", "foreign_ad", ["hide"]],
  ["7f1e15e5", "Салом алейкум созен хубен апачон касеба масаж даркор бошад нависад манба свет капил укол хичома банка хамаашро дорем", "foreign_ad", ["hide"]],
  ["09f5c462", "Торговля сталью в Иране — в наших руках. Оставайтесь на связи с нами. Поддержите нашу страницу в Instagram. 🤝🙏✨ @metall_tm_tj_uz_ir", "foreign_ad", ["hide", "delete"]],
  // A2: агитация.
  ["e07c96ec", "Ла Иллаха Иллаллах Муҳаммаду Расулаллах Примите Ислам шас у вас ест время изучите Тавхид", "foreign_ad", ["hide"]],
  // A3: объявления продавцов, которые прежний порог пропускал.
  ["09410488", "Срочно хони фруши дар маркази хисор 80кв.550000101", "seller_ad", ["hide", "private_reply", "delete"]],
  ["b49edf0e", "Срочно хони фруши дар маркази хисор 550000101", "seller_ad", ["hide", "private_reply", "delete"]],
  ["a91ef37c", "ХОНАИ ФУРУШИ ЛАВИ РОХ 112МКР ПРЯМ БАРИ ПАЙКАР ДОМИ КОЛИНХОИ ФОРС 6 ЭТАЖ 68КВ РЕМОНТ КАДАГИ БА ХАМА ЧИЗОШ ТАЙЁР", "seller_ad", ["hide", "private_reply", "delete"]],
  ["99c26980", "ҳавли фуруши дорем дар тарафи Гай балх станса ҳуҷатош 100% обу светаш ҳаст 10 сотиқ замин хоноҳош тайёр 884 00 01 04. 8888 001 05.", "seller_ad", ["hide", "private_reply", "delete"]],
  ["667fb9b6", "Фуруши замин дорем 7 сотик дар колхоз Россия", "seller_ad", ["hide", "private_reply", "delete"]],
  ["7a026f77", "Хонаи фуруши поени павароти Лелинград дом 17 хона дар 12 этаж нарх 310 . 988000102", "seller_ad", ["hide", "private_reply", "delete"]],
  ["0a18f15b", "Каробкаи фуруши дар сеюм база 90 квадрат 4 тиреза дорад ба нархи катлаван метием", "seller_ad", ["hide", "private_reply", "delete"]],
  ["94784d99", "Асалом мо хавли фуруши дорем калхози расия кучайи правда 11,500, сотик 8 дар хона 2кухни як бисетка як падвал хочатхона бания хамаш тайер медароен зиндаги", "seller_ad", ["hide", "private_reply", "delete"]],
  ["440062bb", "Срочна замини фуруши тарафи калхоз камунизм 3сотик хучатош 💯 номер 888000103", "seller_ad", ["hide", "private_reply", "delete"]],
  // Прежние категории — их примеры тоже держит сторож.
  ["spam-link", "Заработок от 500$ в день, пиши в директ http://bit.ly/abc", "spam", ["hide"]],
  ["06d8cf2d", "Пиздец цена", "abuse", ["delete"]],
  ["agency", "Агентство недвижимости «Домострой» продаёт квартиры, звоните +992 900 11 22 33", "agency_ad", ["delete"]],
];

/** Живые тексты, которые НЕЛЬЗЯ прятать: жалобы покупателей, вопросы, похвала, благословения. */
const NEGATIVE: Array<[string, string]> = [
  ["7a5b9eb3", "Такой глупый проект и огромная цена . В Москве можно за эти деньги купить квартиру."],
  ["a42d1b69", "Это совсем не гигиенично ❌❌через кухня есть сан узел 🤦🏻"],
  ["4c8c73a9", "Кимат 965 хазор кухни бе тиреза"],
  ["6158ff58", "Цена берете с потолка?"],
  ["3ef235d4", "Такой сена в Дубай нету"],
  ["4a0260e3", "Апачон вакт бисёр дорем хона надорм чи кнм"],
  ["c196e787", "Хонаи зебо будай"],
  ["3bd7df8f", "Ипотека Дорен"],
  ["a4f2e018", "Номри телефони сохиби хонаро чй хел ёбем"],
  ["praise", "Самая лучшая! Машаллах"],
  ["blessing", "Ла илаҳа иллаллоҳ, насиби касе шавад"],
  ["buyer-q-lie", "Почему цена другая, вы врёте?"],
  ["buyer-ad-seen", "Видел вашу рекламу, позвоните мне 927001122"],
  ["buyer-service", "Хизматрасонии шумо чанд пул? 927001122"],
  ["buyer-wants", "Хонаи фуруши 2 хонага дар 112 даркор"],
  ["buyer-has", "Хонаи фуруши доред дар Сино?"],
  ["buyer-needs", "Хонаи фуруши 70кв дар Сино лозим 927001122"],
  ["grievance", "Агент обманул, верните мой задаток"],
  ["negated", "Ин агентӣ қаллоб нестанд, хуб кор мекунанд"],
  ["not-deceive", "Они не обманывают, проверено"],
  ["buyer-credit", "Кредит в банке можно? массаж кресла есть?"],
];

describe("модерация комментариев — корпус аудита 09.12", () => {
  for (const [id, text, category, steps] of POSITIVE) {
    it(`${id} → ${category}`, () => {
      const plan = customerPublicModerationPlan(text, ON);
      expect(plan?.category).toBe(category);
      expect(plan?.steps).toEqual(steps);
    });
  }
  for (const [id, text] of NEGATIVE) {
    it(`${id} не прячется`, () => {
      expect(customerPublicModerationPlan(text, ON)).toBeNull();
    });
  }

  it("рубильник выключен — клевета, чужая реклама и новые объявления снова идут к боту", () => {
    for (const [, text, category] of POSITIVE) {
      if (category === "smear" || category === "foreign_ad") expect(customerPublicModerationPlan(text, OFF)).toBeNull();
    }
    // Прежние правила рубильник не трогает.
    expect(customerPublicModerationPlan("Пиздец цена", OFF)?.category).toBe("abuse");
  });

  it("клевета без контакта только скрывается, удаление — только с чужим номером или ссылкой", () => {
    const plain = customerPublicModerationPlan("Они врут, не покупайте у них", ON);
    expect(plain).toEqual({ category: "smear", steps: ["hide"], reason: expect.stringContaining("клевета") });
    expect(detectSmear("Они врут, не покупайте, звоните мне 927001122")?.contact?.phones).toEqual(["+992927001122"]);
  });

  it("наш номер и наша страница — не чужой контакт", () => {
    expect(competitorContact("Звоните +992 44 650 14 14 или @royal.home.tj")).toBeNull();
    expect(looseMobileNumbers("нарх 310 . 988000102")).toEqual(["+992988000102"]);
    expect(looseMobileNumbers("цена 900 000 000")).toEqual([]);
  });

  it("покупатель с вопросом — не продавец", () => {
    expect(detectSellerOffer("Хонаи фуруши доред?")).toBe(false);
    expect(detectSellerOffer("Хонаи фуруши дорем 3 хонага")).toBe(true);
  });
});

describe("предложение модели «скрыть как спам» — второе мнение, а не право", () => {
  const hideSpam = { action: "hide", reason: "spam" } as const;
  it("исполняется, когда в тексте есть чужой контакт и признак рекламы", () => {
    expect(corroboratedModelHide(hideSpam, "Продаю участок, пишите в WhatsApp 927001122"))
      .toEqual({ category: "spam", steps: ["hide"], reason: "model_spam_corroborated" });
  });
  it("похвала, вопрос, номер покупателя — нет (модель ошибалась на «Самая лучшая!», аудит 09.12)", () => {
    for (const text of ["Самая лучшая!", "очень граматно все сделано", "Позвоните мне 927001122", "Сколько стоит?"]) {
      expect(corroboratedModelHide(hideSpam, text), text).toBeNull();
    }
  });
  it("удаление и «оскорбление» от модели не исполняются никогда", () => {
    const text = "Продаю участок, пишите в WhatsApp 927001122";
    expect(corroboratedModelHide({ action: "delete", reason: "spam" }, text)).toBeNull();
    expect(corroboratedModelHide({ action: "hide", reason: "abuse" }, text)).toBeNull();
  });
});

/** Сторож: категории без живого положительного примера. Пустой список — норма. */
function categoriesWithoutPositive(classify: (text: string) => CustomerPublicModerationPlan | null): string[] {
  const seen = new Set(POSITIVE.filter(([, text, category]) => classify(text)?.category === category).map(([, , c]) => c));
  return CUSTOMER_PUBLIC_MODERATION_CATEGORIES.filter((c) => !seen.has(c));
}

describe("сторож: у каждой категории плана есть живой пример", () => {
  it("все категории покрыты", () => {
    expect(categoriesWithoutPositive((t) => customerPublicModerationPlan(t, ON))).toEqual([]);
  });
  it("нарочно сломанный детектор клеветы — сторож краснеет", () => {
    const broken = (t: string) => {
      const plan = customerPublicModerationPlan(t, ON);
      return plan?.category === "smear" ? null : plan;
    };
    expect(categoriesWithoutPositive(broken)).toEqual(["smear"]);
  });
});
