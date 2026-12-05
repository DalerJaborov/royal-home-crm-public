import { describe, expect, it } from "vitest";
import { isShortLiveText, moveEmojiToEnd, placeEmoji } from "../src/lib/emojiPlacement.js";
import { humanizeAssistantText } from "../src/telegram/assistantHumanText.js";
import { tidyPart } from "../src/lib/shabnamPacing.js";

describe("смайлик: короткая живая реплика — в конец, без точки (владелец 30.11.2026)", () => {
  it("строка со скрина", () => {
    const src = "🤝 Бале, фикри хуб аст, Баҳодур, раҳмат барои пешниҳод";
    expect(placeEmoji(src)).toBe("Бале, фикри хуб аст, Баҳодур, раҳмат барои пешниҳод 🤝");
    expect(humanizeAssistantText(src)).toBe("Бале, фикри хуб аст, Баҳодур, раҳмат барои пешниҳод 🤝");
  });
  it("с точкой до и после смайлика", () => {
    expect(placeEmoji("Хорошо.🙂")).toBe("Хорошо 🙂");
    expect(placeEmoji("🙂 Хорошо.")).toBe("Хорошо 🙂");
    expect(placeEmoji("Хорошо. 🙂")).toBe("Хорошо 🙂");
    expect(tidyPart("🙂 Хорошо.")).toBe("Хорошо 🙂");
  });
  it("вопрос и многоточие сохраняются, смайлик в середине остаётся", () => {
    expect(placeEmoji("😊 Как дела?")).toBe("Как дела? 😊");
    expect(placeEmoji("Сегодня 🔥 три показа")).toBe("Сегодня 🔥 три показа");
    expect(placeEmoji("Без смайлика.")).toBe("Без смайлика.");
    expect(moveEmojiToEnd("👍")).toBe("👍");
  });
  it("длинный рекламный текст остаётся «в начало»", () => {
    const long = `Чистый холст для вашего интерьера, просторная квартира рядом с метро и парком, готова к заселению, торг уместен. ${"Звоните прямо сейчас, покажем в любое время. ".repeat(3)}🎨`;
    expect(isShortLiveText(long)).toBe(false);
    expect(placeEmoji(long).endsWith("🎨")).toBe(false);
    expect(placeEmoji(long)).toContain("🎨 Звоните прямо сейчас");
    expect(placeEmoji("Подпись: Чистый холст для вашего интерьера 🎨")).toBe("🎨 Подпись: Чистый холст для вашего интерьера");
    expect(placeEmoji("Наврӯз муборак 🇹🇯")).toBe("🇹🇯 Наврӯз муборак");
  });
  it("список, карточка и ссылка не трогаются режимом «в конец»", () => {
    expect(placeEmoji("• Цена ниже рынка ✅")).toBe("• ✅ Цена ниже рынка");
    expect(isShortLiveText("Цена: 100\nМетраж: 50\nЭтаж: 3")).toBe(false);
    expect(isShortLiveText("Смотрите https://royalhome.tj 🏠")).toBe(false);
    expect(isShortLiveText("Первая строка\nВторая\nТретья")).toBe(false);
  });
});
