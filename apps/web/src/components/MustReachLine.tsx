import { Clock, PhoneOff, Trash2 } from "lucide-react";
import type { MustReachCardView } from "@royal-home/shared";
import { useMustReach } from "../hooks/useMustReach";
import { dushanbeDate, dushanbeTime } from "../lib/date";

/**
 * СРОК ДОЗВОНА — ОДНА СТРОКА У КНОПКИ «ПОЗВОНИТЬ» (владелец 24.12.2026: «не окном, не плашкой, а частью
 * нашего дизайна… аккуратненько после кнопки позвонить»).
 *
 * Своей кнопки «поговорил» нет намеренно: отметку о звонке мимо CRM владелец убрал 29.09.2026. Строка уходит сама
 * после разговора через CRM, ответа в переписке, показа, отказа или Корзины. Не дозвонились хотя бы день — рядом
 * появляется «В Корзину», одинаково на ПК и телефоне; решает человек.
 */
export function mustReachLineText(duty: Pick<MustReachCardView, "deadlineAt" | "missedDays">, now: Date = new Date()): { text: string; strong: string } {
  if (duty.missedDays > 0) {
    return { text: "Не дозвонились", strong: `${duty.missedDays} ${duty.missedDays === 1 ? "день" : duty.missedDays < 5 ? "дня" : "дней"}` };
  }
  const day = { day: "numeric", month: "long" } as const;
  const due = dushanbeDate(duty.deadlineAt, day);
  const when = due === dushanbeDate(now, day) ? "сегодня"
    : due === dushanbeDate(new Date(now.getTime() + 86_400_000), day) ? "завтра" : due;
  return { text: `Дозвониться ${when}`, strong: `до ${dushanbeTime(duty.deadlineAt)}` };
}

/**
 * НОМЕР ПОД ПОДОЗРЕНИЕМ — В ТОЙ ЖЕ СТРОКЕ (24.12.2026, «+992 и восемь цифр»): не отдельной плашкой, а
 * строкой у кнопки «Позвонить», и у карточек без задачи «Дозвониться» тоже. Текст считает сервер
 * (lib/clientPhoneSuspect.ts): он видит настоящие цифры, а сотрудник с маской — нет.
 */
export function MustReachLine({ clientId, onTrash }: { clientId: string; onTrash?: () => void }) {
  const q = useMustReach(clientId);
  const duty = q.data?.duty;
  const phoneHint = q.data?.phoneHint ?? null;
  if (q.isError || (!duty && !phoneHint)) return null;
  const missed = !!duty && duty.missedDays > 0;
  const line = duty ? mustReachLineText(duty) : null;
  return (
    <>
      {line && (
        <div className="must-reach-line" data-missed={missed || undefined}>
          <Clock className="i" aria-hidden />
          <span>{line.text} <b>{line.strong}</b></span>
          {missed && onTrash && (
            <button type="button" className="must-reach-trash" onClick={onTrash}>
              <Trash2 className="i" aria-hidden />
              В Корзину
            </button>
          )}
        </div>
      )}
      {phoneHint && (
        <div className="must-reach-line" data-missed role="note">
          <PhoneOff className="i" aria-hidden />
          <span>{phoneHint}</span>
        </div>
      )}
    </>
  );
}
