import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const html = readFileSync(join(root, "index.html"), "utf8");

describe("favicon вкладки", () => {
  const hrefs = [...html.matchAll(/<link rel="icon"[^>]*href="([^"]+)"/g)].map((m) => m[1]);

  it("в index.html есть svg, png и ico, svg первым", () => {
    expect(hrefs[0]).toBe("/favicon.svg");
    expect(hrefs).toEqual(expect.arrayContaining(["/favicon-32.png", "/favicon-16.png", "/favicon.ico"]));
  });

  it("каждая ссылка ведёт на существующий файл, источник лежит в brand-src", () => {
    for (const h of hrefs) expect(existsSync(join(root, "public", h)), h).toBe(true);
    expect(existsSync(join(root, "brand-src", "favicon.svg"))).toBe(true);
    expect(existsSync(join(root, "public", "favicon-32-dark.png"))).toBe(true);
  });

  it("svg сам следует теме браузера, png-пара и размеры для поиска на месте, .ico содержит 16+32+48", () => {
    expect(readFileSync(join(root, "public", "favicon.svg"), "utf8")).toContain("prefers-color-scheme: dark");
    expect(html).toMatch(/favicon-32-dark\.png"[^>]*prefers-color-scheme: dark/);
    for (const n of [48, 96, 120, 192]) expect(hrefs).toContain(`/favicon-${n}.png`);
    const ico = readFileSync(join(root, "public", "favicon.ico"));
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(3);
  });
});
