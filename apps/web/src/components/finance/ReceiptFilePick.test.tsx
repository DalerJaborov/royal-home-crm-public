import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { ReceiptFilePick } from "./ReceiptFilePick";

describe("ReceiptFilePick: чек без родного «Choose File»", () => {
  it("родное поле скрыто, видны кнопка «Прикрепить чек» и «Файл не выбран»", () => {
    const html = renderToStaticMarkup(<ReceiptFilePick file={null} onPick={vi.fn()} />);
    expect(html).toContain("Прикрепить чек");
    expect(html).toContain("Файл не выбран");
    expect(html).toContain("cef-file-native");
    expect(html).toContain('aria-hidden="true"');
  });
  it("показывает имя выбранного файла", () => {
    const html = renderToStaticMarkup(<ReceiptFilePick file={new File(["x"], "check.pdf")} onPick={vi.fn()} />);
    expect(html).toContain("check.pdf");
    expect(html).not.toContain("Файл не выбран");
  });
  it("в CSS родное поле скрыто, а «Повторять» — строка с переключателем", () => {
    const clean = readFileSync(new URL("../../theme-2026-clean.css", import.meta.url), "utf8");
    expect(clean).toMatch(/\.cef-file-native\s*\{[^}]*opacity:\s*0/);
    const sheet = readFileSync(new URL("./ClaudeExpenseSheet.tsx", import.meta.url), "utf8");
    expect(sheet).toContain('cef-field cef-field-row"><span>Повторять');
    expect(sheet).not.toMatch(/<input type="file"/);
  });
});
