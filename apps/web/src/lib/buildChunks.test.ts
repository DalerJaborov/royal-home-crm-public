import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { manualChunkFor } from "./buildChunks";

describe("manualChunkFor — что едет в стартовые куски", () => {
  it("общий пакет @royal-home/shared не собирается в один кусок (иначе схемы всех экранов грузятся на старте)", () => {
    expect(manualChunkFor("D:\\CRM\\packages\\shared\\dist\\schemas.js")).toBeUndefined();
    expect(manualChunkFor("/repo/node_modules/@royal-home/shared/dist/index.js")).toBeUndefined();
    expect(manualChunkFor("/repo/node_modules/zod/v4/classic/schemas.js")).toBeUndefined();
  });

  it("тяжёлые библиотеки ленивых экранов не попадают в ручные куски", () => {
    for (const pkg of ["maplibre-gl", "recharts", "leaflet", "motion", "@dnd-kit/core", "react-virtuoso"]) {
      expect(manualChunkFor(`/repo/node_modules/${pkg}/dist/index.js`)).toBeUndefined();
    }
  });

  it("react, роутер и планировщик — одним куском (порядок инициализации)", () => {
    for (const pkg of ["react", "react-dom", "react-router", "react-router-dom", "scheduler"]) {
      expect(manualChunkFor(`C:\\x\\node_modules\\${pkg}\\index.js`)).toBe("react-vendor");
    }
    expect(manualChunkFor("/x/node_modules/@tanstack/react-query/build/index.js")).toBe("state-vendor");
    expect(manualChunkFor("/x/node_modules/lucide-react/dist/esm/icons/house.js")).toBe("icons");
  });

  it("тела значков нового вида — своим куском, остальной код look — нет", () => {
    expect(manualChunkFor("D:\\CRM\\apps\\web\\src\\components\\look\\royalIconData.ts")).toBe("royal-icons");
    expect(manualChunkFor("/repo/apps/web/src/components/look/RoyalIcon.tsx")).toBeUndefined();
    expect(manualChunkFor("/repo/apps/web/src/components/look/objects/objectIconData.ts")).toBeUndefined();
  });

  it("vite.config.ts берёт разбиение отсюда, а не держит свою копию", () => {
    const config = readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8");
    expect(config).toMatch(/manualChunks:\s*manualChunkFor/);
    expect(config).not.toMatch(/return\s+"shared"/);
  });

  it("пакет shared помечен sideEffects:false (иначе бочка не отряхивается)", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../../../packages/shared/package.json", import.meta.url), "utf8"));
    expect(pkg.sideEffects).toBe(false);
  });
});
