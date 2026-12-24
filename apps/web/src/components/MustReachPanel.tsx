import { PhoneCall, Trash2 } from "lucide-react";
import { useMustReach, useMustReachPersonalPhone } from "../hooks/useMustReach";
import { dushanbeDateTime } from "../lib/date";
import { MutationError } from "./MutationError";

/**
 * «ДОЗВОНИТЬСЯ ДО КЛИЕНТА» В КАРТОЧКЕ (владелец 24.12.2026: «обязательно надо дозвониться»).
 *
 * Одна строка и одна кнопка: агент поговорил с личного телефона или в WhatsApp-звонке, которого CRM не видит, —
 * отмечает это сам. Разговор через CRM, ответ клиента в переписке, показ, отказ и Корзина закрывают задачу без кнопки.
 * После 3 рабочих дней без ответа — предложение «В Корзину» с готовой причиной; решает человек, клиенту ничего не уходит.
 * Один компонент на ПК и телефон.
 */
export function MustReachPanel({ clientId, onTrash }: { clientId: string; onTrash?: () => void }) {
  const q = useMustReach(clientId);
  const mark = useMustReachPersonalPhone(clientId);
  const duty = q.data?.duty;
  if (q.isError || !duty) return null;
  const proposed = duty.status === "proposed";
  const title = proposed
    ? "3 рабочих дня не удалось дозвониться"
    : duty.missedDays > 0
      ? `Дозвониться до клиента: не вышло ${duty.missedDays} ${duty.missedDays === 1 ? "день" : "дня"}`
      : `Дозвониться до клиента до ${dushanbeDateTime(duty.deadlineAt)}`;
  const hint = proposed
    ? "Автозвонки остановлены. Поговорили — отметьте; нет — отправьте карточку в Корзину, её можно вернуть."
    : duty.cause === "returning"
      ? "Клиент снова обратился сам. Если не дозвонитесь, задача останется и напомнит снова."
      : "Новая заявка. Если не дозвонитесь, задача останется и напомнит снова.";
  return (
    <section aria-label="Дозвониться до клиента" className="sq-card must-reach card" data-status={duty.status}
      // Рамка предупреждения — как у плашки «клиента передали» в карточке: свойства карточки темы сильнее класса.
      style={proposed ? { borderColor: "var(--warn)", background: "var(--warn-bg)" } : undefined}>
      <p className="must-reach-title">
        <PhoneCall className="i" aria-hidden />
        {title}
      </p>
      <p className="must-reach-hint quiet">{hint}</p>
      <div className="must-reach-actions">
        <button type="button" className="sq-btn sq-btn-secondary" disabled={mark.isPending} onClick={() => mark.mutate()}>
          Поговорил с личного телефона
        </button>
        {proposed && onTrash && (
          <button type="button" className="sq-btn sq-btn-secondary must-reach-trash" onClick={onTrash}>
            <Trash2 className="i" aria-hidden />
            В Корзину: «Не вышли на связь»
          </button>
        )}
      </div>
      <MutationError mutation={mark} variant="rh2" />
    </section>
  );
}
