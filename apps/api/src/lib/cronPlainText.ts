import { FUNCTION_REGISTRY } from "@royal-home/shared";

/**
 * КРОН-ЗАДАЧА СЛОВАМИ ДЛЯ ВЛАДЕЛЬЦА (25.12.2026, аудит CRM часть 5, №4): как называется и чем грозит её поломка.
 *
 * Тревога «Крон-тик market-weekly-crawl упал» владельцу ничего не говорит. Здесь две строки на задачу: что не
 * работает и что из-за этого случится. Список не обязан быть полным: остальные берут имя из реестра функций
 * (packages/shared/src/functionStatus.ts), а если их нет и там, тревога честно говорит «служебная задача».
 * `important`: в сводной тревоге такие задачи названы первыми.
 */
export interface CronPlainText {
  title: string;
  harm: string;
  important?: boolean;
}

const PLAIN: Readonly<Record<string, CronPlainText>> = {
  // Клиенты и деньги
  "customer-inbox-jobs": { title: "разбор сообщений клиентов", harm: "Бот не видит новые сообщения и не отвечает.", important: true },
  "customer-outbox-jobs": { title: "отправка ответов клиентам", harm: "Готовые ответы бота не уходят клиентам.", important: true },
  "customer-intake-jobs": { title: "создание карточек из переписки", harm: "Новые клиенты из чатов не попадают в CRM.", important: true },
  "background-jobs": { title: "очередь фоновых дел", harm: "Стоят отложенные сообщения, публикации и расшифровка звонков.", important: true },
  "stuck-pending-messages": { title: "досылка застрявших сообщений", harm: "Сообщения, которые не ушли сразу, останутся неотправленными.", important: true },
  "customer-turn-catch-up": { title: "повтор ответа бота", harm: "Клиент, на чьём сообщении бот запнулся, останется без ответа.", important: true },
  "lead-distribution": { title: "раздача новых клиентов агентам", harm: "Новые заявки лежат в очереди, их никто не берёт.", important: true },
  "lead-stale-reassignment": { title: "передача непринятых заявок", harm: "Заявка, которую агент не принял, никому не передаётся.", important: true },
  "incoming-call-lead-sweep": { title: "заявки из входящих звонков", harm: "Звонившие клиенты не попадают в CRM.", important: true },
  "live-calls-sweep": { title: "учёт идущих звонков", harm: "Итоги звонков не записываются в карточки.", important: true },
  "missed-call-redial": { title: "автоперезвон пропущенным", harm: "Клиентам, которые не дозвонились, никто не перезванивает.", important: true },
  "callback-connect": { title: "обратный звонок по просьбе клиента", harm: "Клиенты, попросившие перезвонить, ждут зря.", important: true },
  "voicemail-ingest": { title: "сообщения автоответчика", harm: "Голосовые сообщения клиентов не доходят до агентов.", important: true },
  "backup-freshness": { title: "проверка резервных копий", harm: "Если копии базы перестанут делаться, мы об этом не узнаем.", important: true },
  "payment-reminders": { title: "напоминания об оплатах", harm: "Срок оплаты можно пропустить.", important: true },
  "exchange-rate": { title: "курс доллара", harm: "Цены и отчёты считаются по старому курсу.", important: true },
  "balance-watch": { title: "проверка баланса сервисов", harm: "Кончатся деньги на сервисе, и он выключится без предупреждения.", important: true },
  "token-and-finance-daily": { title: "проверка ключей и финансов", harm: "Истёкший ключ канала или регулярный платёж останутся незамеченными.", important: true },
  "reels-autoboost": { title: "автопродвижение роликов", harm: "Реклама роликов не запускается и не останавливается сама.", important: true },
  "meta-ads-sync": { title: "данные рекламы Meta", harm: "Расходы и заявки с рекламы на экране устарели." },
  "finance-pdf-monthly": { title: "месячный финансовый отчёт", harm: "Отчёт за месяц не придёт." },
  "monthly-report": { title: "месячный отчёт", harm: "Отчёт за месяц не готов, снимок месяца не сохранён.", important: true },
  "daily-kpi": { title: "показатели агентов за день", harm: "Рейтинг и показатели стоят на вчерашнем дне." },
  "morning-report": { title: "утренний отчёт", harm: "Утренняя сводка не придёт." },
  "deal-stale-pipeline": { title: "контроль зависших сделок", harm: "О сделке без движения никто не напомнит." },
  "meeting-reminders": { title: "напоминания о показах", harm: "Агент и клиент могут забыть о встрече.", important: true },
  "showing-confirmations": { title: "подтверждение показов", harm: "Клиентов не спрашивают, придут ли они на показ." },
  // Рынок
  "market-weekly-crawl": { title: "полный сбор объявлений Somon", harm: "Цены рынка и подбор объявлений устаревают.", important: true },
  "market-somon-incremental": { title: "сбор новых объявлений Somon", harm: "Новые объявления не видны, цены рынка устаревают.", important: true },
  "market-paydo-daily": { title: "полный сбор объявлений Paydo", harm: "Цены рынка и подбор объявлений устаревают." },
  "market-paydo-incremental": { title: "сбор новых объявлений Paydo", harm: "Новые объявления Paydo не видны." },
  "market-own-match": { title: "поиск наших объектов на площадках", harm: "Не узнаем, что наш объект выставили другие или сменили цену." },
  "market-buyer-alerts": { title: "новые объявления под покупателей", harm: "Агентам не приходят подходящие объявления." },
  "market-median-history": { title: "история цен рынка", harm: "В графике цен появится пропущенный день." },
  // Соцсети
  "instagram-comments": { title: "ответы на комментарии в Instagram", harm: "Комментарии остаются без ответа." },
  "social-video-schedule": { title: "ролики по расписанию", harm: "Запланированные ролики не выходят." },
  "photo-posts-tick": { title: "посты с фото", harm: "Запланированные посты не выходят." },
  "daily-stories": { title: "ежедневные истории", harm: "Истории не выходят." },
  // Служебное
  "director-alert-queue-flush": { title: "доставка тревог руководству", harm: "Тревоги не доходят до телефона.", important: true },
  "data-cleanup": { title: "ночная уборка базы", harm: "База растёт, со временем CRM станет медленнее." },
  "disk-cleanup": { title: "уборка диска сервера", harm: "Диск может заполниться, и CRM остановится.", important: true },
  "log-cleanup": { title: "уборка журналов", harm: "Журналы растут и занимают место." },
};

export function cronPlainText(name: string): CronPlainText {
  const own = Object.prototype.hasOwnProperty.call(PLAIN, name) ? PLAIN[name] : undefined;
  if (own) return own;
  const def = FUNCTION_REGISTRY.find((f) => f.cron?.includes(name));
  if (def) return { title: `«${def.title}»`, harm: `Сейчас не делается: ${def.what}` };
  return { title: `служебная задача ${name}`, harm: "Её работа сейчас не делается. Покажите это сообщение разработчику." };
}

/** Имена со своим текстом: тест сверяет, что таких задач правда есть (опечатка молча вернула бы общий текст). */
export const CRON_PLAIN_NAMES: readonly string[] = Object.keys(PLAIN);
