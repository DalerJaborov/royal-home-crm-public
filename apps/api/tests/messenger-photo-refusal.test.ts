import { describe, expect, it } from "vitest";
import { messengerPhotoRefusalLine } from "../src/messengers/meta.js";

/**
 * ПОЧЕМУ У MESSENGER НЕТ ФОТО (24.12.2026, поток N2). ФАКТ (прод, 30 дней): 0 фото из 73 попыток, а отказ глотался молча.
 * Строка журнала различает «Meta не разрешает» и прочие отказы и не несёт ни ключа, ни id человека, ни текста Meta.
 */
describe("причина отказа фото Messenger", () => {
  it("нет права (код 10 / 200–299 / 230 / 100+33) — «Meta не разрешает», с кодом и подкодом", () => {
    for (const [code, subcode] of [[10, null], [200, null], [230, null], [100, 33]] as const) {
      const body = JSON.stringify({ error: { message: "Object with ID '1234567890' does not exist", type: "OAuthException", code, error_subcode: subcode ?? undefined } });
      const line = messengerPhotoRefusalLine(400, body);
      expect(line.text).toContain("Meta не разрешает");
      expect(line.text).toContain(`код ${code}`);
      if (subcode) expect(line.text).toContain(`подкод ${subcode}`);
      // Текст ответа Meta (в нём бывает id человека) в строку не попадает.
      expect(line.text).not.toContain("1234567890");
      expect(line.key).toBe(`messenger-profile-pic:400:${code}:${subcode ?? "-"}`);
    }
  });
  it("прочий отказ и не-JSON — просто «отказ Meta» с HTTP", () => {
    expect(messengerPhotoRefusalLine(500, "oops").text).toBe("Фото собеседника Messenger не получено: отказ Meta (HTTP 500).");
    expect(messengerPhotoRefusalLine(400, JSON.stringify({ error: { code: 4, type: "<script>" } })).text).toBe(
      "Фото собеседника Messenger не получено: отказ Meta (HTTP 400, код 4).");
  });
});
