-- Дата «с какого момента сотрудник считается новичком» для анкеты про день рождения (28.11.2026); пусто = значение из кода.
ALTER TABLE "Settings" ADD COLUMN "birthdayNewcomerSince" TIMESTAMP(3);
