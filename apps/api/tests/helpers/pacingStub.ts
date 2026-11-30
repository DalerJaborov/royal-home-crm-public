/**
 * Заглушка модуля человеческого темпа (lib/shabnamPacing.ts) для тестов, которые грузят настоящие assistantDelivery.ts и
 * assistantBot.ts в песочнице (runInNewContext) с картой зависимостей (30.11.2026): темп выключен, сообщения не режутся,
 * реакции уходят сразу в переданную функцию. Сам темп проверяют tests/shabnam-pacing*.test.ts.
 */
export function pacingStub(react?: (...args: any[]) => unknown): Record<string, unknown> {
  const off = { enabled: false, reactionMinMs: 2000, reactionMaxMs: 10000, pauseMinMs: 2000, pauseMaxMs: 7000, pauseCapMs: 9000 };
  return {
    loadPacing: async () => off,
    gapBetweenMs: () => 0,
    showActionFor: async () => {},
    splitLiveSpeech: (text: string) => [text],
    splitVoiceSpeech: (text: string) => [text],
    VOICE_GAP_MIN_MS: 3000,
    VOICE_GAP_MAX_MS: 7000,
    reactPaced: async (...args: any[]) => { await react?.(...args); return "immediate"; },
    reactAfterDelay: async (...args: any[]) => (react ? react(...args) : "sent"),
  };
}
