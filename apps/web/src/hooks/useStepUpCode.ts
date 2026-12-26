import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { fallbackDeadline, type DeliveryChannel } from "../lib/codeDelivery";
import { loginRetryAfterMs } from "../lib/loginRetry";
import { currentPushEndpoint } from "../lib/pushEndpoint";

/**
 * Подтверждение личности кодом (СМС, запасной канал — Telegram), когда у
 * сотрудника не включена двухфакторная защита. Пароля в системе больше нет
 * (19.10.2026): `GET /auth/step-up` отвечает `method: "totp" | "code"`, для
 * `"code"` код высылает `POST /auth/step-up/send-code`, а проверяет тот же
 * `POST /auth/step-up { code }`, что и для кода из приложения.
 *
 * Общий для StepUpGate (замок раздела) и StepUpDialog (окно перед действием).
 */

export type StepUpMethod = "totp" | "code";

/**
 * Чем подтверждать — спрашиваем сервер и НЕ угадываем (26.12.2026). Раньше любой сбой вопроса читался как «кодом из СМС»:
 * у кого включён код из приложения, тому уходила СМС, которую сервер заведомо не примет. Теперь сбой — это сбой: экран
 * показывает «Повторить», код не отправляется. `S` — остальные поля ответа, нужные экрану.
 */
export function useStepUpStatus<S extends { method: StepUpMethod }>() {
  const [status, setStatus] = useState<S | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    api<S>("/auth/step-up").then(setStatus).catch(() => setFailed(true));
  }, []);
  useEffect(load, [load]);
  return { status, setStatus, failed, retry: load };
}

interface SendCodeResponse {
  channel: DeliveryChannel;
  /** Для channel "push" (только у кого нет ни таджикского номера, ни Telegram,
   *  и только на другое его устройство): через сколько секунд сервер пришлёт СМС. */
  fallbackAfterSec?: number;
  phoneHint: string;
  resendAfterSec?: number;
  telegramAvailable: boolean;
  devCode?: string;
}

export interface StepUpCodeState {
  channel: DeliveryChannel;
  /** Момент (мс), когда сервер сам шлёт СМС после пуша; 0 — отсчёта нет. */
  fallbackAt: number;
  phoneHint: string | null;
  telegramAvailable: boolean;
  /** Момент (мс), раньше которого «Отправить ещё раз» недоступно. */
  resendAt: number;
  sending: boolean;
  sendError: string | null;
}

export function useStepUpCode(onDevCode?: (code: string) => void) {
  const inFlight = useRef(false);
  const resendDeadline = useRef(0);
  const [state, setState] = useState<StepUpCodeState>({
    channel: "sms",
    fallbackAt: 0,
    phoneHint: null,
    telegramAvailable: false,
    resendAt: 0,
    sending: false,
    sendError: null,
  });

  const send = useCallback(
    async (channel?: "sms" | "telegram") => {
      if (inFlight.current || Date.now() < resendDeadline.current) return;
      inFlight.current = true;
      setState((s) => ({ ...s, sending: true, sendError: null }));
      try {
        // Адрес подписки этого браузера: код подтверждения сюда пушем не придёт
        // (кто сел за чужую открытую вкладку, не должен увидеть его здесь же).
        const pushEndpoint = channel ? undefined : await currentPushEndpoint();
        const r = await api<SendCodeResponse>("/auth/step-up/send-code", {
          method: "POST",
          body: { ...(channel ? { channel } : {}), ...(pushEndpoint ? { pushEndpoint } : {}) },
        });
        resendDeadline.current = Date.now() + (r.resendAfterSec ?? 60) * 1000;
        setState({
          channel: r.channel,
          fallbackAt: fallbackDeadline(r.channel, r.fallbackAfterSec, Date.now()),
          phoneHint: r.phoneHint,
          telegramAvailable: r.telegramAvailable,
          resendAt: resendDeadline.current,
          sending: false,
          sendError: null,
        });
        // devCode приходит только на локальном стенде.
        if (r.devCode) onDevCode?.(r.devCode);
      } catch (err) {
        const wait = loginRetryAfterMs(err);
        if (wait !== null) resendDeadline.current = Date.now() + wait;
        setState((s) => ({
          ...s,
          resendAt: resendDeadline.current,
          sending: false,
          sendError: wait !== null ? null : err instanceof Error ? err.message : "Не удалось отправить код",
        }));
      } finally {
        inFlight.current = false;
      }
    },
    [onDevCode],
  );

  return { ...state, send };
}
