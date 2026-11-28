// СКОЛЬКО ВРЕМЕНИ БОТ ВПРАВЕ ДОГНАТЬ СООБЩЕНИЕ, ПРИШЕДШЕЕ НА ПАУЗЕ (29.11.2026). Одно правило на оба пути бота.
//
// ФАКТ (прод, переписка 1a59f7b1, второй номер WhatsApp «Арван»): сотрудник писал клиенту из приложения WhatsApp
// Business (эхо дошло, автор — сотрудник), бот встал на паузу на час; клиент ответил СОТРУДНИКУ голосовым и «Ма Далери
// программист» в 17:12–17:13 по Душанбе. Пауза кончилась в 18:12, а в 03:01 ночью повтор «зависших» (крон раз в 30 минут,
// задание ai-reply-retry) проиграл этот ход старым путём бота и отправил «Передал агенту.». Причина — правка #503
// (28.11, 02:21): окно повтора стало «сутки Meta», а исключение «клиент у агента» сняли; про сообщения, пришедшие
// сотруднику на паузе, повтор не знал ничего. Сторож ядра (customerTurnCatchUp.ts) это же решил пределом в три часа:
// старше — ответ бота звучит невпопад, такое идёт человеку (дверь «клиент ждёт» к тому моменту уже сказала о нём).
//
// Здесь — сам предел и проверка для старого пути (lib/stuckConversations.ts, jobs/aiReplyRetry.ts). У ядра своё число
// CATCH_UP_MAX_AGE_HOURS (customerTurnCatchUp.ts, его сейчас правит соседняя ветка); что числа равны, сторожит тест
// tests/pause-catch-up-window.test.ts — разошлись, он красный. Свести в одно место — следующей правкой ядра.

/** Бот догоняет сообщение, пришедшее на паузе, только если ему не больше трёх часов. */
export const PAUSE_CATCH_UP_MAX_AGE_HOURS = 3;

/** Реплика с временем (история BotConversation.messages). */
interface TimedMessage { role: string; at?: string | null }

/**
 * true — последнее сообщение клиента пришло, пока бот стоял на паузе (сотрудник ведёт переписку или бота выключили
 * руками), и с тех пор прошло больше PAUSE_CATCH_UP_MAX_AGE_HOURS: бот на него сам уже не отвечает.
 * Нет времени у реплики или нет паузы — false (решают прочие правила повтора).
 */
export function heldThroughPauseTooLong(
  history: readonly TimedMessage[],
  pausedUntil: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!pausedUntil) return false;
  let lastUser: TimedMessage | undefined;
  for (let i = history.length - 1; i >= 0; i--) if (history[i]!.role === "user") { lastUser = history[i]; break; }
  const at = lastUser?.at ? Date.parse(lastUser.at) : NaN;
  if (!Number.isFinite(at)) return false;
  return at < pausedUntil.getTime() && now.getTime() - at > PAUSE_CATCH_UP_MAX_AGE_HOURS * 3_600_000;
}
