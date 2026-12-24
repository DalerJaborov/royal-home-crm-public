import { Clock, Trash2 } from "lucide-react";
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

export function MustReachLine({ clientId, onTrash }: { clientId: string; onTrash?: () => void }) {
  const q = useMustReach(clientId);
  const duty = q.data?.duty;
  if (q.isError || !duty) return null;
  const missed = duty.missedDays > 0;
  const { text, strong } = mustReachLineText(duty);
  return (
    <div className="must-reach-line" data-missed={missed || undefined}>
      <Clock className="i" aria-hidden />
      <span>{text} <b>{strong}</b></span>
      {missed && onTrash && (
        <button type="button" className="must-reach-trash" onClick={onTrash}>
          <Trash2 className="i" aria-hidden />
          В Корзину
        </button>
      )}
    </div>
  );
}
