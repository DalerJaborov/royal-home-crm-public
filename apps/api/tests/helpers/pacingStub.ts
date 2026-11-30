/**
 * Заглушка модуля человеческого темпа (lib/shabnamPacing.ts) для тестов, которые грузят настоящие assistantDelivery.ts и
 * assistantBot.ts в песочнице (runInNewContext) с картой зависимостей (30.11.2026): темп выключен, сообщения не режутся,
 * реакции уходят сразу в переданную функцию (итог доставки — в onDelivered, как у настоящего reactPaced).
 * Сам темп проверяют tests/shabnam-pacing*.test.ts; настоящие таймеры реакции в группе — pacingTimerStub ниже.
 */
import * as real from "../../src/lib/shabnamPacing.js";

export function pacingStub(react?: (...args: any[]) => unknown): Record<string, unknown> {
  const off = { enabled: false, reactionMinMs: 2000, reactionMaxMs: 10000, pauseMinMs: 2000, pauseMaxMs: 7000, pauseCapMs: 9000 };
  return {
    loadPacing: async () => off,
    gapBetweenMs: () => 0,
    showActionFor: async () => {},
    splitLiveSpeech: (text: string) => [text],
    splitLiveSpeechAll: (parts: string[]) => parts,
    REPLY_MAX_PIECES: 6,
    splitVoiceSpeech: (text: string) => [text],
    VOICE_GAP_MIN_MS: 3000,
    VOICE_GAP_MAX_MS: 7000,
    seriesGuard: async () => async () => true,
    enterChatSeries: async () => () => undefined,
    withoutAssistantSlot: (wait: () => Promise<unknown>) => wait(),
    runWithPacingYield: (_slot: unknown, work: () => Promise<unknown>) => work(),
    stopPacedSeries: () => undefined,
    reactPaced: async (c: unknown, m: unknown, e: unknown, opts?: { beforeSend?: () => Promise<boolean>; onDelivered?: (d: unknown) => unknown }) => {
      if (opts?.beforeSend && !(await opts.beforeSend())) { await opts.onDelivered?.("skipped"); return "immediate"; }
      const delivery = react ? await react(c, m, e) : "sent";
      await opts?.onDelivered?.(delivery);
      return "immediate";
    },
  };
}

/**
 * Темп ВКЛЮЧЁН для реакций: настоящий reactPaced с настоящим таймером 2–10 с, отправка — в переданную функцию.
 * Для проверки «реакция не держит ход» (ревью 30.11.2026, B1) под vi.useFakeTimers().
 */
export function pacingTimerStub(react: (...args: any[]) => unknown): Record<string, unknown> {
  return {
    ...pacingStub(react),
    stopPacedSeries: real.stopPacedSeries,
    reactPaced: (c: string, m: number, e: string, opts: real.ReactionOptions = {}) =>
      real.reactPaced(c, m, e, { ...opts, cfg: opts.cfg ?? { ...real.DEFAULT_PACING }, send: async (...args) => react(...args) }),
  };
}

/**
 * Темп ВКЛЮЧЁН для доставки, очередь серий чата — НАСТОЯЩАЯ (enterChatSeries), паузы нулевые, тишина по базе не
 * читается. Для проверки «одиночный ответ в очереди группы не ждёт чужую серию» (ревью 30.11.2026, N-B1).
 */
export function pacingSeriesStub(react?: (...args: any[]) => unknown): Record<string, unknown> {
  return {
    ...pacingStub(react),
    loadPacing: async () => ({ ...real.DEFAULT_PACING }),
    enterChatSeries: real.enterChatSeries,
  };
}
