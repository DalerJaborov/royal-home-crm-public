import { z } from "zod";
import { findPropertiesByRef, findTrashedPropertyByRef } from "../../../lib/propertyRefLookup.js";
import { loadMoneyContext } from "../../../lib/money.js";
import { canSeeTrashedProperties } from "../../../lib/trashAccess.js";
import { trashActorOf } from "../actor.js";
import { presentPropertyBrief, presentTrashedProperty } from "./propertyPresenter.js";
import { registryNotesFor, type AssistantRegistryNote } from "./registryBrief.js";
import type { AssistantReadToolPlugin } from "./types.js";

/**
 * find_property — ОБЪЕКТ ПО НОМЕРУ, ССЫЛКЕ ИЛИ АДРЕСУ (П3, группа «read»).
 *
 * «ОБ-000088», «88», ссылка на пост Instagram, адрес — до 5 карточек. В отличие от
 * `search_properties` ищет среди ВСЕХ неудалённых, и проданный/снятый объект находится
 * со своим статусом. Разбор «ссылки» — lib/propertyRefLookup.ts. Права как у списка
 * объектов в REST: каталог общий для всех ролей; своя висящая заявка на удаление прячет
 * объект у автора заявки (тому, у кого нет properties.delete). Корзина по словам адреса не
 * ищется; по ТОЧНОМУ номеру удалённого объекта приходит справка «в Корзине, удалён тогда-то,
 * кем» (пачка 2, 07.11.2026, правило lib/trashAccess.ts) — без продавца и контактов.
 */
const argsSchema = z.object({ ref: z.string().trim().min(1).max(300) });

export const findPropertyTool: AssistantReadToolPlugin = {
  name: "find_property",
  level: "A",
  description:
    "Найти объект недвижимости по номеру («ОБ-000088», «88»), ссылке на пост Instagram или адресу/названию. " +
    "Возвращает до 5 карточек со статусом (в том числе проданные и снятые) и ссылкой href. Зови, когда человек " +
    "назвал КОНКРЕТНЫЙ объект. НЕ зови для подбора под требования клиента (бюджет, комнаты, район) — для него " +
    "search_properties. " +
    "Ссылки Somon в карточках не хранятся — искать по ним нельзя. " +
    "Удалённый объект по номеру приходит строкой inTrash с note — перескажи её, не говори «не найден».",
  parameters: {
    type: "object",
    properties: {
      ref: { type: "string", description: "Номер ОБ-000088 или 88, ссылка Instagram, либо слова адреса/названия. Номер передавай так, как написал человек, с приставкой: «ПР-001299» не сокращай до «1299»" },
    },
    required: ["ref"],
  },
  statusPhrase: "Ищу объект…",
  async run(rawArgs, { actor }) {
    const parsed = argsSchema.safeParse(rawArgs);
    if (!parsed.success) return { error: "Укажите номер, ссылку или адрес объекта" };
    const canDelete = actor.permissions?.has("properties.delete") ?? false;
    const found = await findPropertiesByRef(parsed.data.ref, {
      hideOwnPendingDeleteFor: canDelete ? undefined : actor.id,
      limit: 5,
      viewer: { id: actor.id, canViewAllClients: actor.canViewAllClients },
    });
    if (found.kind === "somon") {
      return { total: 0, items: [], note: "Ссылки Somon в карточке объекта не хранятся — найти объект по ним нельзя" };
    }
    const money = await loadMoneyContext();
    const registry = await registryNotesFor(found.properties, { surface: actor.surface });
    const items: ((ReturnType<typeof presentPropertyBrief> & Partial<AssistantRegistryNote>) | ReturnType<typeof presentTrashedProperty>)[] =
      found.properties.map((p) => ({ ...presentPropertyBrief(p, money, actor), ...registry.get(p.id) }));
    // Номер удалённого объекта (живой с этим номером не нашёлся) — справка «в Корзине» первой
    // строкой, а не «не найден» (пачка 2). Только по точному номеру/id, не по словам адреса.
    const exactLive = (found.kind === "id" || found.kind === "shortId") && found.properties.length > 0;
    if (!exactLive) {
      const trash = trashActorOf(actor);
      const trashed = canSeeTrashedProperties(trash) ? await findTrashedPropertyByRef(parsed.data.ref) : null;
      if (trashed) items.unshift(presentTrashedProperty(trashed, trash));
    }
    return {
      total: items.length,
      matchedBy: found.kind,
      items,
      // Номер клиента или продавца вместо номера объекта — сказать это, а не «не найден» (охота 22.12.2026).
      ...(found.note ? { note: found.note } : items.length === 0 ? { note: "Объект не найден" } : {}),
    };
  },
};
