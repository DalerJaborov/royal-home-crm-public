import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConversationMessage } from "@royal-home/shared";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { replySourceLabels as desktopLabels, messageTimeText as desktopTime, messageRenderKey as desktopKey } from "../pages/Messages";
import { replySourceLabels as mobileLabels, messageTimeText as mobileTime, messageRenderKey as mobileKey } from "./mobile/MobileChatView";
import { replyTargetLabels as clientLabels, messageTimeText as clientTime, messageRenderKey as clientKey } from "./ClientChatPanel";

describe("chat source labels and legacy timestamps", () => {
  it("uses opaque distinct labels when channel identity is hidden and indexed labels for duplicate channels", () => {
    expect(desktopLabels([null, null])).toEqual(["Чат 1", "Чат 2"]);
    expect(mobileLabels([null, null])).toEqual(["Чат 1", "Чат 2"]);
    expect(clientLabels(["INSTAGRAM", "INSTAGRAM"])).toEqual(["Instagram 1", "Instagram 2"]);
    expect(desktopLabels(["TELEGRAM", "WHATSAPP", "TELEGRAM"])).toEqual(["Telegram 1", "WhatsApp", "Telegram 3"]);
  });

  it("shows nothing for a missing legacy timestamp and never manufactures a time (one rule, three screens)", () => {
    for (const label of [desktopTime, mobileTime, clientTime]) {
      expect(label(undefined)).toBe("");
      expect(label(null)).toBe("");
      expect(label("2026-10-26T09:00:00.000Z")).toMatch(/^\d{2}:\d{2}$/);
    }
    expect(desktopTime).toBe(mobileTime);
    expect(mobileTime).toBe(clientTime);
  });

  it("scopes duplicate message mids to their source conversation in all renderers", () => {
    const first = { role: "user", content: "first", mid: "duplicate-mid", sourceConversationId: "source-a", sourceMessageIndex: 0 } as ConversationMessage;
    const second = { ...first, content: "second", sourceConversationId: "source-b", sourceMessageIndex: 0 } as ConversationMessage;
    for (const key of [desktopKey, mobileKey, clientKey]) {
      expect(key(first, 0)).not.toBe(key(second, 1));
      expect(key(first, 0)).toContain("source-a");
      expect(key(second, 1)).toContain("source-b");
    }
  });
});

describe("перевод реплик в переписке убран (владелец 24.12.2026)", () => {
  // «Показать перевод на русский» не нужен: всегда оригинал. Перевод расшифровок звонков (CallDetails) остаётся.
  const SRC = join(__dirname, "..");
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? (name === "node_modules" || name === "__tests__" ? [] : walk(p)) : [p];
  });
  it("ни одна лента не рисует кнопку перевода и не зовёт /conversations/:id/translate", () => {
    const offenders = walk(SRC)
      .filter((p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p))
      // Звонки: перевод расшифровки остаётся (CallDetails → TranscriptView, POST /interactions/:id/translate).
      .filter((p) => !/[\\/](CallDetails|TranscriptView)\.tsx$/.test(p))
      .filter((p) => {
        const text = readFileSync(p, "utf8");
        return text.includes("Показать перевод на русский") || /conversations\/\$\{[^}]+\}\/translate/.test(text) || text.includes("MessageTranslateToggle");
      });
    expect(offenders).toEqual([]);
  });
});
