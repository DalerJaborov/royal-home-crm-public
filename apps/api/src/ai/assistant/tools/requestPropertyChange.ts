import { z } from "zod";
import { isReadOnlyRole, MARKET_TYPES, PROPERTY_CONDITIONS, PROPERTY_TYPES } from "@royal-home/shared";
import {
  PROPERTY_CHANGE_KIND_HINTS,
  PROPERTY_CHANGE_KIND_LABELS,
  formatPropertyCode,
  type CreatePropertyChangeRequestInput,
} from "@royal-home/shared";
import { AssistantActionError } from "../../../lib/assistantActions.js";
import { makeChangeRequestExecutor } from "./changeRequestTool.js";
import { plainField } from "./safeField.js";
import type { CARD_REQUEST_FIELDS } from "../../../lib/propertyChangeRequests.js";
import { assertAddressIsNotDistrict, districtPatch } from "./districtPatch.js";
import type { AssistantWriteToolPlugin } from "./types.js";
import { previewPropertyField } from "./propertyText.js";

/**
 * request_property_change — изменение ОПУБЛИКОВАННОГО объекта в трёх видах: данные карточки
 * (CARD_DATA), убрать из соцсетей (UNPUBLISH) и «Другое» (OTHER). Цена и статус — отдельные
 * инструменты. Перемонтаж — `send_to_remake`.
 * Данные карточки СВОЕГО объекта применяются сразу после «Подтвердить» (владелец 15.11.2026:
 * «через Шабнам и без неё можно менять любые свои данные»; правило — одно с REST,
 * lib/propertyAccess.ts::canApplyChangeDirectly); у чужого объекта, «убрать из соцсетей» и
 * «Другое» — заявка руководителю. Право — `properties.requestChange`.
 */
const KINDS = ["CARD_DATA", "UNPUBLISH", "OTHER"] as const;

const argsSchema = z.object({
  ref: z.string().trim().min(1).max(200),
  kind: z.enum(KINDS),
  /** OTHER: что нужно изменить своими словами. */
  text: z.string().trim().max(2000).optional(),
  /** CARD_DATA: поля карточки → новые значения (набор и типы проверяет сервис заявок). */
  patch: z.record(z.string(), z.unknown()).optional(),
  /** UNPUBLISH: каналы; пусто — все, где ролик вышел. */
  channels: z.array(z.string().min(1).max(40)).max(12).optional(),
  comment: z.string().trim().max(2000).optional(),
});

/** Значение поля для карточки: Decimal/дата → простой JSON. */
const plainValue = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/** Названия районов для «было → станет»: в заявке лежит id, человеку показываем слова. */
const districtLabels = new WeakMap<object, { was: string; becomes: string }>();

export const requestPropertyChangeExecutor = makeChangeRequestExecutor<z.infer<typeof argsSchema>>({
  tool: "request_property_change",
  kind: (args) => args.kind,
  directKinds: ["CARD_DATA"],
  parseArgs: (raw) => argsSchema.parse(raw),
  async buildBody(args, property, actor): Promise<CreatePropertyChangeRequestInput> {
    switch (args.kind) {
      case "OTHER":
        if (!args.text) throw new AssistantActionError(400, "BAD_ARGS", "Опишите, что нужно изменить.");
        return { kind: "OTHER", payload: { text: args.text }, comment: args.comment };
      case "CARD_DATA":
        if (!args.patch || Object.keys(args.patch).length === 0) {
          throw new AssistantActionError(400, "BAD_ARGS", "Укажите, какие данные в карточке нужно поменять.");
        }
        {
          await assertAddressIsNotDistrict(args.patch.address, actor.sourceText);
          const { patch, labels } = await districtPatch(args.patch, property.id);
          if (labels) districtLabels.set(args, labels);
          return { kind: "CARD_DATA", payload: { patch, remake: false }, comment: args.comment };
        }
      case "UNPUBLISH":
        return { kind: "UNPUBLISH", payload: { channels: args.channels }, comment: args.comment };
    }
  },
  describe(args, property, payload) {
    const code = formatPropertyCode(property.shortId);
    const where = `${code} · ${previewPropertyField(property.address, 80) ?? previewPropertyField(property.title, 80) ?? ""}`.trim();
    const label = PROPERTY_CHANGE_KIND_LABELS[args.kind];
    const patch = (payload as { patch?: Record<string, unknown> }).patch;
    const existing = property as unknown as Record<string, unknown>;
    const was: Record<string, unknown> = { Объект: where };
    const becomes: Record<string, unknown> = {};
    if (args.kind === "CARD_DATA" && patch) {
      const district = districtLabels.get(args);
      for (const [field, value] of Object.entries(patch)) {
        if (field === "districtId" && district) {
          was["Район"] = district.was;
          becomes["Район"] = district.becomes;
          continue;
        }
        if (field === "description") {
          // Длинный текст не влез бы в сообщение Telegram: показываем начало, пишется весь.
          was["Описание"] = previewPropertyField(existing.description as string | null, 900) ?? "нет";
          becomes["Описание"] = plainField(String(value ?? ""), 900) || "пусто";
          continue;
        }
        was[field] = plainValue(existing[field]);
        becomes[field] = plainValue(value);
      }
    } else if (args.kind === "UNPUBLISH") {
      was["Ролик вышел в"] = (property.publishedChannels ?? []).join(", ") || "нигде";
      becomes["Снять из"] = args.channels?.length ? args.channels.join(", ") : "всех сетей, где вышел";
    } else {
      becomes["Что изменить"] = plainField(args.text, 300);
    }
    becomes["Заявка"] = "будет создана и уйдёт руководителю на решение";
    return {
      title: `${label}: ${code}, заявка руководителю`,
      was,
      becomes,
      risk: `Сразу ничего не изменится — заявку решает руководитель. ${PROPERTY_CHANGE_KIND_HINTS[args.kind]}`,
    };
  },
});

/**
 * Поля patch для Gemini. Пустую схему объекта (`{type:"object"}` без свойств) Gemini
 * отвергает с 400 — и падал бы ВЕСЬ запрос помощника, а не только этот инструмент
 * (поймано тестом реестра при сборке П3). Ключи — подмножество CARD_REQUEST_FIELDS
 * (проверяется типом); набор и значения всё равно проверяет сервер заявок
 * (`parseCardPatch`). Район модель называет словом (district), в id его переводит код; детали и удобства — через kind=OTHER.
 */
const CARD_PATCH_PROPERTIES: Partial<Record<(typeof CARD_REQUEST_FIELDS)[number] | "district", Record<string, unknown>>> = {
  type: { type: "string", enum: [...PROPERTY_TYPES], description: "Тип объекта" },
  rooms: { type: "integer", description: "Комнат" },
  areaSqm: { type: "number", description: "Площадь, м²" },
  floor: { type: "integer", description: "Этаж" },
  totalFloors: { type: "integer", description: "Этажей в доме" },
  windowCount: { type: "integer", description: "Окон" },
  condition: { type: "string", enum: [...PROPERTY_CONDITIONS], description: "Состояние/ремонт" },
  marketType: { type: "string", enum: [...MARKET_TYPES], description: "Рынок: новостройка/вторичка/котлован" },
  district: { type: "string", description: "Район города — названием. «Район Сино» — это сюда, а не в адрес" },
  address: { type: "string", description: "Адрес: улица, дом, ориентир. Не район" },
  documents: { type: "string", description: "Документы" },
  description: { type: "string", description: "Описание объекта для сайта — новый текст ЦЕЛИКОМ, словами человека, без выдумок. Цена, телефон и район сюда не нужны" },
};

export const requestPropertyChangePlugin: AssistantWriteToolPlugin = {
  name: "request_property_change",
  level: "C",
  description:
    "Изменить данные карточки объекта (своему — сразу, в том числе пока он на подготовке; чужому опубликованному — заявкой руководителю), " +
    "убрать ролик из соцсетей или передать другую просьбу заявкой «Другое». Звать: «поправь этаж в ОБ-88», «поменяй описание 88 на …» (patch.description), «попроси директора поменять…». " +
    "Для цены, статуса и перемонтажа есть отдельные инструменты. После подготовки коротко предложи подтвердить.",
  parameters: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Номер объекта: «ОБ-000088», «88» или id" },
      kind: { type: "string", enum: [...KINDS], description: "Выбери вид заявки по смыслу просьбы. Код используется только в вызове." },
      text: { type: "string", description: "Что нужно изменить для заявки «Другое» (не короче 10 символов)" },
      patch: {
        type: "object",
        description: "Для правки карточки передай только поля, которые меняются.",
        properties: CARD_PATCH_PROPERTIES,
      },
      channels: { type: "array", items: { type: "string" }, description: "С каких площадок снять ролик. Без списка будут выбраны все площадки с публикацией." },
      comment: { type: "string", description: "Пояснение руководителю (необязательно)" },
    },
    required: ["ref", "kind"],
  },
  statusPhrase: "Готовлю заявку руководителю…",
  allowed: (actor) => actor.canRequestChange && !isReadOnlyRole(actor.role),
  executor: requestPropertyChangeExecutor as unknown as AssistantWriteToolPlugin["executor"],
};
