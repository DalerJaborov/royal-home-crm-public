import { z } from "zod";
import { isReadOnlyRole } from "@royal-home/shared";
import { CURRENCIES, PROPERTY_CHANGE_KIND_HINTS, formatPropertyCode } from "@royal-home/shared";
import { formatPrice } from "../../seoGenerator.js";
import { roundMoney } from "../../../lib/money.js";
import { narrationPlanAfterPrice } from "../../../lib/narrationForecast.js";
import { expectedPriceDelivery, priceChangeText } from "../../../lib/priceChangeOutcome.js";
import { makeChangeRequestExecutor } from "./changeRequestTool.js";
import { parseSpokenAmount } from "./spokenAmount.js";
import type { AssistantWriteToolPlugin } from "./types.js";
import { previewPropertyField } from "./propertyText.js";

/**
 * change_property_price — ФАЗА 1 (док. §3): цена опубликованного объекта меняется
 * не напрямую, а заявкой `PRICE_CHANGE`, как кнопкой «Цена изменилась» в
 * карточке; руководитель одобряет существующим экраном, и CRM обновляет сайт и
 * подписи. Прямое изменение (фаза 2, lib/propertyUpdate.ts) — отдельная пачка.
 * Деньги — только через lib/money.ts (`roundMoney`, `toCents` в сервисе).
 */
const argsSchema = z.object({
  ref: z.string().trim().min(1).max(200),
  // Модель иногда присылает число строкой, а голосом говорят «85 тысяч»: parseSpokenAmount даёт 85000.
  newPrice: z.preprocess(parseSpokenAmount, z.number().positive().max(1_000_000_000)),
  currency: z.enum(CURRENCIES).optional(),
  /** Той же фразой просят озвучить и выложить ролик с новой ценой (26.12.2026). */
  renewVoice: z.boolean().optional(),
});

export const changePropertyPriceExecutor = makeChangeRequestExecutor<z.infer<typeof argsSchema>>({
  tool: "change_property_price",
  kind: "PRICE_CHANGE",
  directKinds: ["PRICE_CHANGE"],
  parseArgs: (raw) => argsSchema.parse(raw),
  async buildBody(args) {
    return {
      kind: "PRICE_CHANGE",
      payload: { newPrice: roundMoney(args.newPrice), currency: args.currency, remake: false },
    };
  },
  async directPreview(args, property, actor) {
    const card = { price: roundMoney(args.newPrice), currency: args.currency ?? property.currency };
    const narration = await narrationPlanAfterPrice(property.id, { actorId: actor.agentId, renewVoice: args.renewVoice, card });
    return {
      becomes: narration.text ? { "Озвучка и ролик": [narration.text, narration.warning].filter(Boolean).join(" ") } : {},
      risk: `${priceChangeText(expectedPriceDelivery(property), { ...narration, text: null, warning: null }, "will")} Передумали — кнопка «Отменить» вернёт прежнюю цену.`,
    };
  },
  applyOptions: (args) => ({ renewVoice: args.renewVoice }),
  describe(args, property) {
    const code = formatPropertyCode(property.shortId);
    const currency = args.currency ?? property.currency;
    const channels = (property.publishedChannels ?? []).join(", ");
    return {
      title: `Цена объекта ${code}: заявка руководителю`,
      was: {
        Объект: `${code} · ${previewPropertyField(property.address, 80) ?? previewPropertyField(property.title, 80) ?? ""}`.trim(),
        Цена: formatPrice(Number(property.price), property.currency),
        "На сайте": property.publishedOnSite ? "опубликован" : "не опубликован",
        "В соцсетях": channels || "нигде",
      },
      becomes: {
        Цена: formatPrice(roundMoney(args.newPrice), currency),
        Заявка: "будет создана и уйдёт руководителю на одобрение",
      },
      risk: `Цена не изменится сразу: будет создана заявка руководителю. ${PROPERTY_CHANGE_KIND_HINTS.PRICE_CHANGE}${args.renewVoice ? " Озвучка и ролик сейчас не заказываются: попросите о них, когда цену одобрят." : ""}`,
    };
  },
});

export const changePropertyPricePlugin: AssistantWriteToolPlugin = {
  name: "change_property_price",
  level: "C",
  description:
    "Изменить ЦЕНУ объекта (своему — сразу, в том числе пока он на подготовке; чужому опубликованному — заявкой руководителю) " +
    "(было → станет, потом человек подтверждает). " +
    "Звать, когда просят поменять/снизить/поднять цену объекта: «подними цену ОБ-88 до 95 000». " +
    "НЕ звать для поиска объекта (find_property) и для смены статуса (change_property_status). Цена сама не меняется — " +
    "после подтверждения уйдёт заявка руководителю, а для СВОЕГО объекта цена меняется сразу после подтверждения. " +
    "Просьба с ценой И озвучкой или постом («279-а 1 миллиону 290 ҳазор озвучка кунед, пост кунед», «поставь 500 тысяч, озвучь и выложи») — ВСЕГДА сначала этот инструмент, один раз, с renewVoice: true. " +
    "Озвучка с новой ценой собирается сама: request_narration после него НЕ звать. В ответе и на карточке сказано, где цена обновится, где останется старой и выйдет ли ролик заново, — перескажи это человеку целиком. " +
    "Если в ответе отказ или «изменено, но не всё» — перескажи причину, не говори «готово». После вызова ответь одной фразой: «Подтвердите».",
  parameters: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Номер объекта: «ОБ-000088», «88» или id. Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" },
      newPrice: { type: "number", description: "Новая цена ЧИСЛОМ в единицах валюты: «85 тысяч» = 85000, «полтора миллиона» = 1500000" },
      currency: { type: "string", enum: ["USD", "TJS"], description: "Валюта новой цены; не указывай, если валюта объекта не меняется" },
      renewVoice: { type: "boolean", description: "true — той же фразой просят озвучить или выложить ролик с новой ценой" },
    },
    required: ["ref", "newPrice"],
  },
  statusPhrase: "Готовлю заявку на новую цену…",
  allowed: (actor) => actor.canRequestChange && !isReadOnlyRole(actor.role),
  executor: changePropertyPriceExecutor as unknown as AssistantWriteToolPlugin["executor"],
};
