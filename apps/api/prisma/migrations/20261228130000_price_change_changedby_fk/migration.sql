-- PriceChange.changedById стал необязательным (смену цены может сделать сайт или сама CRM): у такой связи при удалении
-- сотрудника поле обнуляется, а не блокирует удаление. Приводит внешний ключ к schema.prisma (prisma migrate diff пуст).
ALTER TABLE "PriceChange" DROP CONSTRAINT "PriceChange_changedById_fkey";
ALTER TABLE "PriceChange" ADD CONSTRAINT "PriceChange_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "Agent"("id") ON DELETE SET NULL ON UPDATE CASCADE;
