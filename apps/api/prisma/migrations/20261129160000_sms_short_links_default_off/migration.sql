-- Короткие ссылки в СМС — ВЫКЛ, пока на сайте royalhome.tj нет маршрута /s/ (решение владельца 29.11.2026).
-- Колонка добавлена в этом же выпуске (20261129140000), поэтому сброс в false ничего не перетирает.
ALTER TABLE "Settings" ALTER COLUMN "smsShortLinksEnabled" SET DEFAULT false;
UPDATE "Settings" SET "smsShortLinksEnabled" = false;
