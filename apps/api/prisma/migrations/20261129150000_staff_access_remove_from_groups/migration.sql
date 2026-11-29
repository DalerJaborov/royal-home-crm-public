-- Удаление из групп Telegram только при увольнении/удалении (ревью director-control, 29.11.2026).
ALTER TABLE "StaffAccessRevocation" ADD COLUMN "removeFromGroups" BOOLEAN NOT NULL DEFAULT false;
