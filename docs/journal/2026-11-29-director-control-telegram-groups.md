# 29.11.2026 — Шабнам управляет группами Telegram (director-control, этап 1)

## Что изменилось
- **Права бота проверяются сами** (`lib/telegramGroupRights.ts`): `getChatMember` на себя в каждой известной группе
  (`lib/telegramWorkGroups.ts`: рабочие группы Шабнам, Академия и группа Royal Home из `Settings.newcomerGroupChatIds`,
  канал, обсуждение, доп. чаты). Через минуту после старта worker, раз в сутки (крон `telegram-group-rights`, 09:17 по Душанбе)
  и сразу на событие `my_chat_member`. Итог — таблица `TelegramGroupBotRights`; руководству одно сообщение о НОВОЙ проблеме
  (пока та же — молчим), рабочие группы и группы новичка ещё и в «Здоровье системы».
- **Подписка на события состава**: `TELEGRAM_ALLOWED_UPDATES` (одно место для polling и вебхука) + `chat_member`,
  `my_chat_member`, `chat_join_request`. Вебхук, подписанный раньше, досылается сам (`ensureWebhookAllowedUpdates`:
  тот же адрес и секрет, очередь не сбрасывается, `ip_address` не передаём). Выключатель `TELEGRAM_WEBHOOK_AUTO_ALLOWED_UPDATES=0`.
- **Приглашение = ссылка на одного** (`lib/telegramGroupInvites.ts`, таблица `TelegramGroupInvite`): `createChatInviteLink`
  `member_limit=1`, сутки, только в личку привязанному сотруднику; новая ссылка отзывает прежнюю.
  **Почему не заявка**: `member_limit` и `creates_join_request` взаимоисключающие (Bot API); владелец: «без подтверждения,
  автоматически». Ошибку лечит событие `chat_member` (`telegram/groupMembershipUpdates.ts`): вошёл чужой — ban+unban,
  ссылка отозвана, своему новая, руководству пуш; коллегу-сотрудника не выгоняем. Группы «по заявкам» не ломаются:
  бот одобряет заявку только того, чьего входа ждёт, и только если учётка активна и Telegram тот же.
- **Свои сообщения в группах** — номер и время в `TelegramGroupBotMessage` (без текста, 48 часов, крон чистит):
  удалить и закрепить своё сообщение можно только по `message_id`. Пишут оба процесса (`startGroupSentLog`).
- **Инструменты Шабнам** (`ai/assistant/tools/telegramGroupTools.ts`, только личка, директор/админ с `agents.manage`,
  админ-класс `assistantAdminGuard`): `list_telegram_groups`, `invite_to_group`, `remove_from_group` (ban+unban;
  `forever` — без разбана, карточка «необратимо»; учётка владельца — отказ), `pin_group_message`, `delete_group_messages`.
- **Меню команд по ролям** (`lib/telegramCommandMenus.ts`, `setMyCommands` со scope): сотрудникам в личке `/new`, `/start`;
  админам групп `/assistant_*`; меню клиентов (scope default) НЕ трогаем — его могли задать в BotFather. Уволенному меню
  снимается в шаге «telegram» гашения доступов; там же отзываются его неиспользованные ссылки.
- Починка черновика: регулярка номера группы строкой (`d` вместо `\d`), заявка сверялась через несуществующую связь.

## Возможности Bot API, которые мы НЕ используем (core.telegram.org/bots/api, сверено 29.11.2026)
| Возможность | Польза для Шабнам | Решение |
|---|---|---|
| `setMessageReaction` | реакция вместо «ок» | уже используется (bot.ts, assistantBot.ts — и в группах) |
| `pinChatMessage` / `unpinChatMessage` | закреп по просьбе директора | **подключено** |
| `deleteMessages` | удалить своё | **подключено** |
| `setMyCommands` со scope | меню по ролям | **подключено** (без scope default) |
| `sendPoll` | опрос команды («кто завтра на показе») | полезно, не делали: нужен сценарий владельца |
| темы форума (`createForumTopic`, `message_thread_id`) | разнести группу по темам | только если группу переведут в форум |
| `createChatSubscriptionInviteLink`, `editChatInviteLink` | платные/правка ссылок | не нужно |
| `restrictChatMember` | «только читать» вместо удаления | можно для стажёров; не просили |
| `setChatMenuButton` + Mini App | кнопка CRM в личке | полезно, отдельная задача (вход в CRM из Telegram) |
| `getChatAdministrators`, `getChatMemberCount` | «кто админ», «сколько в группе» | дёшево добавить в `list_telegram_groups`, если спросят |
| `approveChatJoinRequest`/`declineChatJoinRequest` | заявки | одобряем только своего; чужие не отклоняем |

## Чем проверено
- `npx vitest run tests/telegram-group-admin.test.ts` — 11/11 (ссылка на одного, чужой убран и ссылка отозвана, дубль не
  разбирается, коллега не выгоняется, заявка только своему, увольнение отзывает ссылки, владелец — отказ, группа только известная).
- Смежные: staff-access-revocation, assistant-admin-guard, assistant-staff-rights, ai-assistant-tool-registry — зелёные.
- `npm run build:api` 0.

## Что проверить живьём (только владелец, на проде)
- После выката в журнале worker: `[telegram] права бота в группах: проверено N, проблем M, вебхук refreshed|ok`.
- В личке Шабнам: «какие у тебя права в группах» — у Академии и группы Royal Home должны быть «Приглашать по ссылке» и
  «Блокировать участников». Если «бот не администратор» — выдать права в Telegram (группа → Управление → Администраторы).
- `Settings.newcomerGroupChatIds` на проде пустой, пока директор не задаст: первая — Академия, вторая — группа Royal Home.

## Осталось
- Этап 2 (цепочка новичка) подписывается на `onGroupInviteJoined`.
