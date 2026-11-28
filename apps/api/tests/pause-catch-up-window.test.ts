import { describe, expect, it } from "vitest";
import { heldThroughPauseTooLong, PAUSE_CATCH_UP_MAX_AGE_HOURS } from "../src/lib/pauseCatchUpWindow.js";
import { CATCH_UP_MAX_AGE_HOURS } from "../src/lib/customerTurnCatchUp.js";

/**
 * Прод 29.11.2026, переписка 1a59f7b1 (второй номер WhatsApp «Арван», время UTC): сотрудник писал клиенту из приложения,
 * бот на паузе 12:12:47–13:12:48; клиент ответил сотруднику в 12:12:50 и 12:13:05; в 22:01 повтор «зависших» отправил
 * ботом «Передал агенту.» (03:01 по Душанбе).
 */
const agent = { kind: "agent", agentId: "a-1", agentName: "Маъруф" };
const live = [
  { role: "assistant", content: "Напомнил агенту о вас, он с вами свяжется.", by: { kind: "bot" }, at: "2026-11-26T21:15:47.939Z" },
  { role: "assistant", content: "ком Далериман Махди", by: agent, at: "2026-11-27T12:12:48.591Z" },
  { role: "user", content: "[🎤]", at: "2026-11-27T12:12:50.730Z" },
  { role: "user", content: "Ма Далери программист.", at: "2026-11-27T12:13:05.316Z" },
];
const pausedUntil = new Date("2026-11-27T13:12:48.771Z");

describe("сообщение, пришедшее сотруднику на паузе", () => {
  it("живой случай: в 22:00 UTC (кронный повтор) бот уже не догоняет", () => {
    expect(heldThroughPauseTooLong(live, pausedUntil, new Date("2026-11-27T22:00:00Z"))).toBe(true);
  });

  it("сразу после конца паузы (меньше трёх часов) — догоняет, как решили в #503", () => {
    expect(heldThroughPauseTooLong(live, pausedUntil, new Date("2026-11-27T13:20:00Z"))).toBe(false);
  });

  it("сообщение пришло ПОСЛЕ паузы (сбой ИИ, клиент ждёт) — правило не мешает повтору", () => {
    const after = [...live, { role: "user", content: "алло?", at: "2026-11-27T14:00:00Z" }];
    expect(heldThroughPauseTooLong(after, pausedUntil, new Date("2026-11-27T22:00:00Z"))).toBe(false);
  });

  it("паузы не было или у реплики нет времени — решают прочие правила", () => {
    expect(heldThroughPauseTooLong(live, null, new Date("2026-11-27T22:00:00Z"))).toBe(false);
    expect(heldThroughPauseTooLong([{ role: "user", content: "x" }], pausedUntil, new Date("2026-11-27T22:00:00Z"))).toBe(false);
  });

  it("одно число на оба пути: старый повтор и сторож ядра догоняют одинаково долго", () => {
    expect(PAUSE_CATCH_UP_MAX_AGE_HOURS).toBe(CATCH_UP_MAX_AGE_HOURS);
  });
});
