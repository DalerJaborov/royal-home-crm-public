-- Владелец продукта (29.11.2026, «Мысли Шабнам»): только флаг, по умолчанию false. Кому поставить — операция в базе
-- по «да» владельца, API его не меняет.
ALTER TABLE "Agent" ADD COLUMN "isOwner" BOOLEAN NOT NULL DEFAULT false;
