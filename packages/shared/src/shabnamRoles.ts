/**
 * РОЛИ ШАБНАМ «МОЗГ КОМПАНИИ» (28.11.2026, docs/shabnam/ROLES-2026-11-28.md) — ОДНО МЕСТО ДЛЯ ВЫКЛЮЧАТЕЛЕЙ И ПОДПИСОК.
 *
 * Выключатели вливаются в общий список «Автоматика ИИ» (automationSwitches.ts) одной строкой, а живут здесь,
 * чтобы параллельные правки общего списка не конфликтовали. Все ВКЛЮЧЕНЫ по умолчанию (колонки `DEFAULT true`).
 *
 * Подписки словами («присылай мне каждый день итог», «больше не присылай»): тема и умолчание по роли. Строки в
 * базе нет — действует умолчание роли; человек сказал «да» или «нет» — строка ShabnamSubscription.
 */

export const SHABNAM_ROLE_SWITCH_KEYS = [
  "shabnamBrainAccessEnabled",
  "shabnamDailyRecapEnabled",
  "shabnamCallCoachEnabled",
  "shabnamPropertyWatchEnabled",
  "shabnamMarketMatchEnabled",
  "shabnamAdBurnEnabled",
  "shabnamCelebrateEnabled",
  "shabnamVideoStatsSnapshotEnabled",
  "shabnamMarketCardsEnabled",
  "shabnamPromisesEnabled",
  "shabnamShowingBriefEnabled",
  "shabnamLostClientsEnabled",
  "shabnamGroupVoiceEnabled",
  "shabnamPhotoAiEnabled",
] as const;

export type ShabnamRoleSwitchKey = (typeof SHABNAM_ROLE_SWITCH_KEYS)[number];

export const SHABNAM_ROLE_SWITCH_LABELS: Record<ShabnamRoleSwitchKey, { title: string; on: string; off: string }> = {
  shabnamBrainAccessEnabled: {
    title: "Шабнам видит всю CRM",
    on: "Шабнам отвечает про оценки звонков, рекламу и её расходы, просмотры объектов на сайте и роликов, итоги звонков после показа, баллы и за что они, наши объекты на Somon и Paydo, цену против рынка. Права у каждого свои: агент видит своё, директор всё.",
    off: "Шабнам про это не знает и отвечает только по объектам, клиентам, сделкам и задачам, как раньше.",
  },
  shabnamDailyRecapEnabled: {
    title: "Итог дня от Шабнам в 22:00",
    on: "В 22:00 по Душанбе Шабнам присылает директору, РОП и тем, кто подписался словами, итог дня: заявки, показы, сделки, звонки, зависшие объекты, рекламу. С картинкой.",
    off: "Итог дня не приходит. Спросить «как прошёл день» у Шабнам можно в любой момент.",
  },
  shabnamCallCoachEnabled: {
    title: "Шабнам разбирает слабые звонки",
    on: "Если ИИ поставил звонку низкий балл, Шабнам коротко пишет агенту в личку: что получилось, где ошибка и что сказать в следующий раз. Несколько звонков подряд складывает в одно сообщение.",
    off: "Разбор звонков не приходит сам. Агент может спросить Шабнам про свои звонки, директор и РОП про все.",
  },
  shabnamPropertyWatchEnabled: {
    title: "Шабнам следит за ценой объекта против рынка",
    on: "Раз в день Шабнам сверяет цены наших квартир с похожими объявлениями на Somon и Paydo (район, комнаты, ремонт). Если цена заметно выше или ниже рынка, пишет агенту объекта с картинкой, раз в 30 дней на объект.",
    off: "Сама не пишет. Список «дороже рынка» остаётся на экране «Рынок».",
  },
  shabnamMarketMatchEnabled: {
    title: "Шабнам пишет, что наш объект висит на Somon или Paydo",
    on: "Когда CRM находит наш объект в чужом объявлении на Somon или Paydo, Шабнам пишет агенту объекта: где висит, за сколько и ссылку. Один раз на объявление.",
    off: "Не пишет. Находки видны в карточке объекта и на экране «Рынок».",
  },
  shabnamAdBurnEnabled: {
    title: "Шабнам предупреждает: реклама тратит без заявок",
    on: "Если реклама за неделю потратила заметные деньги и не принесла ни одной переписки или переписки подорожали вдвое, Шабнам пишет директору и маркетологу, не чаще раза в неделю.",
    off: "Не пишет. Тревоги по рекламе приходят прежним путём.",
  },
  shabnamCelebrateEnabled: {
    title: "Шабнам поздравляет команду в группе",
    on: "Закрытая сделка, первая сделка новичка, день рождения: Шабнам поздравляет в группе команды, отмечает человека, каждый раз новыми словами, с картинкой или стикером. Без сумм.",
    off: "Сама в группе не поздравляет.",
  },
  shabnamVideoStatsSnapshotEnabled: {
    title: "Запоминать просмотры роликов каждый день",
    on: "Раз в сутки CRM сохраняет просмотры, лайки и комментарии роликов на площадках. Так видно, сколько ролик набрал за день и за неделю.",
    off: "Просмотры видны только сейчас, без истории по дням.",
  },
  shabnamMarketCardsEnabled: {
    title: "Шабнам делает картинки по рынку",
    on: "На вопрос про рынок или присланную статью с ценами Шабнам отвечает цифрами из базы и присылает карточки на русском и таджикском, оформление меняется.",
    off: "Отвечает про рынок только текстом.",
  },
  shabnamPromisesEnabled: {
    title: "Шабнам напоминает об обещаниях",
    on: "Если сотрудник в группе пишет «завтра скину», «позвоню вечером», Шабнам в срок мягко напоминает ему в личку. Выполнил и написал в группе «готово», напоминания не будет.",
    off: "Обещания не отслеживаются.",
  },
  shabnamShowingBriefEnabled: {
    title: "Подсказка агенту перед показом",
    on: "Примерно за час до показа Шабнам пишет агенту: что клиент хотел, что уже смотрел, цена объекта против рынка, о чём он спрашивал.",
    off: "Подсказки перед показом нет. Напоминания о показе приходят как раньше.",
  },
  shabnamLostClientsEnabled: {
    title: "Разбор потерянных клиентов раз в неделю",
    on: "По понедельникам Шабнам присылает директору и РОП, со сколькими клиентами за неделю закончили работу без сделки, по какой причине, на каком шаге, у кого чаще и что с этим делать.",
    off: "Разбор не приходит.",
  },
  shabnamPhotoAiEnabled: {
    title: "ИИ сверяет фото нашего объекта с объявлением",
    on: "Если CRM нашла похожее объявление на Somon или Paydo, но уверенности нет, ИИ сравнивает фото обеих сторон. Сказал «та же квартира» уверенно и совпал этаж или точка на карте: агенту приходит «ваш объект висит». До 50 пар в сутки, пара не чаще раза в неделю.",
    off: "Фото сверяются только по отпечатку. Похожие пары без телефона и фото остаются «возможно» и агенту не приходят.",
  },
  shabnamGroupVoiceEnabled: {
    title: "Шабнам иногда отвечает в группе голосом",
    on: "Поздравления и короткие тёплые фразы в группе Шабнам иногда присылает голосовым своим голосом (до 200 знаков), не каждый раз.",
    off: "В группе Шабнам пишет только текстом.",
  },
};

/** Темы подписок, которыми человек управляет словами. */
export const SHABNAM_SUBSCRIPTION_TOPICS = [
  "daily_recap",
  "call_coach",
  "price_watch",
  "market_match",
  "ad_burn",
  "lost_clients",
  "showing_brief",
  "promises",
] as const;

export type ShabnamSubscriptionTopic = (typeof SHABNAM_SUBSCRIPTION_TOPICS)[number];

export const SHABNAM_SUBSCRIPTION_LABELS: Record<ShabnamSubscriptionTopic, string> = {
  daily_recap: "итог дня в 22:00",
  call_coach: "разбор моих слабых звонков",
  price_watch: "цена моих объектов против рынка",
  market_match: "мои объекты на Somon и Paydo",
  ad_burn: "реклама тратит без заявок",
  lost_clients: "разбор потерянных клиентов по понедельникам",
  showing_brief: "подсказка перед показом",
  promises: "напоминания о моих обещаниях",
};

const LEADERS = new Set(["DIRECTOR", "HEAD_OF_SALES"]);
const SELLERS = new Set(["AGENT", "MANAGER", "HEAD_OF_SALES", "DIRECTOR"]);

/** Кому тема подходит вообще (подписаться на чужое по роли нельзя: данных всё равно не будет). */
export function shabnamTopicAllowed(topic: ShabnamSubscriptionTopic, role: string): boolean {
  switch (topic) {
    case "daily_recap":
    case "lost_clients":
      // Итог дня и разбор потерь — цифры всей компании: руководству и акционеру.
      return LEADERS.has(role) || role === "ADMIN" || role === "SHAREHOLDER" || role === "MANAGER";
    case "ad_burn":
      return LEADERS.has(role) || role === "MARKETING" || role === "ADMIN";
    default:
      return SELLERS.has(role);
  }
}

/** Умолчание, пока человек сам ничего не сказал. */
export function shabnamTopicDefault(topic: ShabnamSubscriptionTopic, role: string): boolean {
  switch (topic) {
    case "daily_recap":
    case "lost_clients":
      return LEADERS.has(role);
    case "ad_burn":
      return role === "DIRECTOR" || role === "MARKETING";
    case "call_coach":
    case "price_watch":
    case "market_match":
    case "showing_brief":
    case "promises":
      return SELLERS.has(role);
  }
}
