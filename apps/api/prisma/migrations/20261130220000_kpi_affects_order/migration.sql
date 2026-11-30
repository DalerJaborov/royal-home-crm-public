-- Royal Score не влияет на порядок передач, пока не включено (30.11.2026).
ALTER TABLE "Settings" ADD COLUMN "kpiAffectsOrder" BOOLEAN NOT NULL DEFAULT false;
