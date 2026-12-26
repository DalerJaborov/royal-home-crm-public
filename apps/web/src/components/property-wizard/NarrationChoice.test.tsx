import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { NarrationOptionsView } from "@royal-home/shared";
vi.mock("../../lib/api", () => ({ api: vi.fn() }));
import { NarrationChoice, narrationChoiceForCreate } from "./NarrationChoice";
import { parseVoiceLines } from "../settings/NarrationSettingsPanel";
import { narrationTextRejected, narrationTextRejectedMessage } from "./saveDecision";

const facts = { type: "APARTMENT", rooms: 2, areaSqm: "62", floor: 3, totalFloors: 9, district: "Сино" };
const options: NarrationOptionsView = {
  templates: [
    { id: "tg-short", name: "Кӯтоҳ", lang: "tg", text: "{вид} барои фурӯш. [{комнаты} ҳуҷра.] Масоҳаташ {площадь} метри мураббаъ." },
    { id: "ru-short", name: "Рус", lang: "ru", text: "В продаже {вид}. Площадь {площадь} метров." },
  ],
  endings: [],
  voices: [{ id: "f1", name: "Мадина", gender: "female" }, { id: "m1", name: "Фирӯз", gender: "male" }],
  defaultTemplateId: null, defaultVoiceId: "m1", autoGenerate: true,
};
function render(value = {}) {
  const client = new QueryClient();
  client.setQueryData(["narration-options"], options);
  return renderToStaticMarkup(<QueryClientProvider client={client}><NarrationChoice facts={facts} value={value} onChange={() => {}} /></QueryClientProvider>);
}

describe("wizard narration choice", () => {
  it("builds the Tajik text from the owner's template with numbers as words", () => {
    const html = render();
    expect(html).toContain("Квартира барои фурӯш. Ду ҳуҷра. Масоҳаташ шасту ду метри мураббаъ.");
    expect(html).toContain("Женские"); expect(html).toContain("Мужские");
    // «Сохранить» = одобрить (21.11.2026): подпись говорит правду, просьб «прослушайте» потом нет.
    expect(html).toContain("Озвучка уйдёт монтажёру сразу после сохранения. Послушайте её здесь перед сохранением.");
    expect(html).not.toContain("в CRM и в Шабнам");
    expect(html).toContain("▶ Прослушать");
  });
  it("switches language with the template and keeps the agent's own text", () => {
    expect(render({ templateId: "ru-short" })).toContain("В продаже квартира. Площадь шестьдесят два метров.");
    expect(render({ script: "Свой текст агента про квартиру" })).toContain("Свой текст агента про квартиру");
  });
  it("свой текст с долларами (ревью 21.11): предупреждение до сохранения и честная строка после", () => {
    const html = render({ script: "Квартира за восемьдесят пять тысяч долларов" });
    expect(html).toContain("Цену в озвучке говорим только в сомони");
    expect(html).toContain("озвучка соберётся по шаблону и придёт вам на прослушивание");
    expect(narrationTextRejected({ id: "p", narrationTextRejected: "Цену в озвучке говорим только в сомони" })).toBe("Цену в озвучке говорим только в сомони");
    expect(narrationTextRejected({ id: "p" })).toBeNull();
    expect(narrationTextRejectedMessage("Причина")).toBe("Ваш текст озвучки не принят. Причина. Озвучка соберётся по шаблону и придёт вам на прослушивание.");
  });
  it("чужая цена в своём тексте (26.12.2026): обе суммы и что будет, если сохранить; своя цена — без строки", () => {
    const priced = (script: string) => {
      const client = new QueryClient();
      client.setQueryData(["narration-options"], options);
      return renderToStaticMarkup(<QueryClientProvider client={client}><NarrationChoice facts={{ ...facts, price: "1292000", currency: "TJS" }} value={{ script }} onChange={() => {}} /></QueryClientProvider>);
    };
    const wrong = priced("Хонаи дуҳуҷрагӣ. Нархаш 1 миллиону 290 ҳазор сомонӣ.");
    expect(wrong).toContain("1\u00a0290\u00a0000 сомони"); expect(wrong).toContain("1\u00a0292\u00a0000 сомони");
    expect(wrong).toContain("озвучка соберётся по шаблону с ценой карточки");
    expect(priced("Хонаи дуҳуҷрагӣ. Нархаш 1 миллиону 292 ҳазор сомонӣ.")).not.toContain("narration-text-notice");
  });
  it("sends only meaningful choices with the create request", () => {
    expect(narrationChoiceForCreate({})).toBeUndefined();
    expect(narrationChoiceForCreate({ script: "  коротко " })).toBeUndefined();
    expect(narrationChoiceForCreate({ templateId: "tg-short", voiceId: "f1", script: "Свой текст агента" })).toEqual({ templateId: "tg-short", voiceId: "f1", script: "Свой текст агента" });
  });
  it("«Без озвучки» (12.11.2026): уходит одним флагом, текст и голос скрыты", () => {
    expect(narrationChoiceForCreate({ none: true, voiceId: "f1" })).toEqual({ none: true });
    const html = render({ none: true });
    expect(html).toContain("Без озвучки");
    expect(html).not.toContain("Женские");
  });
  it("последний выбор сотрудника стоит заранее и подписан", () => {
    const client = new QueryClient();
    client.setQueryData(["narration-options"], { ...options, lastChoice: { voiceId: "f1", templateId: "ru-short" } });
    const html = renderToStaticMarkup(<QueryClientProvider client={client}><NarrationChoice facts={facts} value={{}} onChange={() => {}} /></QueryClientProvider>);
    expect(html).toContain("вы выбирали в прошлый раз");
    expect(html).toContain("В продаже квартира. Площадь шестьдесят два метров.");
    expect(html).toMatch(/value="f1"[^>]*checked|checked[^>]*value="f1"/);
  });
  it("шаблон и концовка по типу объекта (16.11.2026): квартире — квартирные, участку — участковые; концовка стоит в конце текста", () => {
    const typed: NarrationOptionsView = { ...options,
      templates: [
        { id: "apt", name: "Квартира 1", lang: "tg", text: "{вид} барои фурӯш.", propertyTypes: ["APARTMENT"] },
        { id: "land", name: "Участок 1", lang: "tg", text: "Замин барои фурӯш аст.", propertyTypes: ["LAND"] },
        { id: "old", name: "Старый", lang: "tg", text: "Шаблони кӯҳна барои фурӯш.", manualOnly: true },
      ],
      endings: [
        { id: "end-apt", lang: "tg", text: "Ба мо дар Директ нависед.", propertyTypes: ["APARTMENT", "HOUSE"] },
        { id: "end-land", lang: "tg", text: "Заминро аз наздик бинед.", propertyTypes: ["LAND"] },
      ] };
    const draw = (type: string) => {
      const client = new QueryClient();
      client.setQueryData(["narration-options"], typed);
      return renderToStaticMarkup(<QueryClientProvider client={client}><NarrationChoice facts={{ ...facts, type }} value={{}} onChange={() => {}} /></QueryClientProvider>);
    };
    const apartment = draw("APARTMENT");
    expect(apartment).toContain("Квартира барои фурӯш. Ба мо дар Директ нависед.");
    expect(apartment).not.toContain("Замин барои фурӯш аст");
    expect(apartment).not.toContain("Заминро аз наздик");
    const land = draw("LAND");
    expect(land).toContain("Замин барои фурӯш аст. Заминро аз наздик бинед.");
    expect(land).not.toContain("Ба мо дар Директ нависед");
    // Кнопки вариантов: подходящие типу и «только вручную», чужого типа нет.
    expect(land).toContain("Участок 1"); expect(land).toContain("Старый"); expect(land).not.toContain("Квартира 1");
  });
  it("предвыбор уходит в запрос кодами: шаблон и концовка, которые агент видит, сервер и соберёт", () => {
    expect(narrationChoiceForCreate({ templateId: "apt", endingId: "end-apt", voiceId: "f1" })).toEqual({ templateId: "apt", endingId: "end-apt", voiceId: "f1" });
    expect(narrationChoiceForCreate({ templateId: "apt", endingId: "" })).toEqual({ templateId: "apt" });
  });
  it("voice lines accept an optional gender", () => {
    expect(parseVoiceLines("a | Мадина | ж\nb | Фирӯз | м\nc | Без пола")).toEqual([
      { id: "a", name: "Мадина", gender: "female" }, { id: "b", name: "Фирӯз", gender: "male" }, { id: "c", name: "Без пола" },
    ]);
  });
});
