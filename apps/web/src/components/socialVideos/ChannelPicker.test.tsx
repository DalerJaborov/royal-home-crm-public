import { describe, expect, it } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { SOCIAL_VIDEO_CHANNELS, SOCIAL_VIDEO_LIMITS } from "@royal-home/shared";
import type { SocialVideoChannelInfo, SocialVideoDestination, SocialVideoDestinationSet } from "@royal-home/shared";
import { ChannelPicker } from "./ChannelPicker";

/**
 * Безопасная публикация на несколько аккаунтов (15.12.2026): кнопки наборов адресов и предупреждение «несколько Instagram:
 * сдвиг и одинаковая подпись» видны ровно тогда, когда выбрано 2+ аккаунтов одной сети.
 */
const infos: SocialVideoChannelInfo[] = SOCIAL_VIDEO_CHANNELS.map((channel) => ({
  channel,
  label: channel,
  connected: true,
  ready: true,
  problem: null,
  limits: SOCIAL_VIDEO_LIMITS[channel],
  accounts:
    channel === "INSTAGRAM"
      ? [
          { id: null, label: "Royal Home", username: null, isDefault: true, ready: true, problem: null },
          { id: "arvan", label: "Arvan", username: null, isDefault: false, ready: false, problem: "На паузе до 14:20 (Душанбе): Meta ограничила аккаунт", pausedUntil: "2026-12-16T09:20:00Z" },
        ]
      : [{ id: null, label: channel, username: null, isDefault: true, ready: true, problem: null }],
}));
const sets: SocialVideoDestinationSet[] = [
  { id: "royal-home", name: "Royal Home — все каналы", destinations: [{ channel: "INSTAGRAM", accountId: null }] },
  { id: "arvan", name: "Arvan — все каналы", destinations: [], hint: "Добавьте аккаунт Arvan в Настройках → Каналы связи" },
];

function render(selected: SocialVideoDestination[]): string {
  return renderToString(
    <ChannelPicker infos={infos} live={{}} liveLoading={false} verdicts={[]} selected={selected} onChange={() => {}} sets={sets} onResumeAccount={() => {}} />
  );
}

describe("ChannelPicker — наборы и сдвиг", () => {
  it("кнопки наборов видны, пустой набор отключён и объяснён подсказкой", () => {
    const html = render([]);
    expect(html).toContain("Royal Home — все каналы");
    expect(html).toContain("Arvan — все каналы");
    expect(html).toContain("Добавьте аккаунт Arvan");
  });

  it("один аккаунт Instagram — предупреждения о сдвиге нет", () => {
    expect(render([{ channel: "INSTAGRAM", accountId: null }])).not.toContain("по очереди");
  });

  it("два аккаунта Instagram — предупреждение о сдвиге 90–240 минут и об одинаковой подписи", () => {
    const html = render([
      { channel: "INSTAGRAM", accountId: null },
      { channel: "INSTAGRAM", accountId: "arvan" },
    ]);
    expect(html).toContain("по очереди");
    expect(html).toContain("90");
    expect(html).toContain("240");
    expect(html).toContain("Подпись у них одна и та же");
  });

  it("аккаунт на паузе: причина видна и есть кнопка «Снять паузу»", () => {
    const html = render([]);
    expect(html).toContain("На паузе до 14:20");
    expect(html).toContain("Снять паузу");
  });
});
