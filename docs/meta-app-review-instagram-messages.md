# App Review: `instagram_manage_messages` для «Royal Home Reels» (подготовлено 16.12.2026, НЕ отправлено)

Кнопку «Отправить на проверку» нажимает владелец. Приложение боевое: настройки, вебхуки и режим Live
не менять. Справочник: `D:/ИИ Асситент для бизнеса/docs/META_PLAYBOOK.md`, раздел 9.

## Зачем

Переписка Instagram идёт через Страницу ключом компании (не зависит от паролей). Без расширенного доступа
(Advanced Access) Meta обещает такую отправку только людям с ролью в приложении. 16.12 путь Страницы
дважды ответил 403/230, а после смены пароля отправлял. Одобрение убирает эту зависимость.

- Приложение: «Royal Home Reels», App ID 1684679092586215.
- Бизнес: Royal Home, ID 989422350585529 (Business Verification пройдена).

## Что запросить

Расширенный доступ: `instagram_manage_messages`. Зависимости кабинет добавит сам или попросит
(`instagram_basic`, `pages_manage_metadata`, `pages_show_list`). Других прав в эту заявку не добавлять:
на каждое лишнее нужно своё видео, и оно же причина отказа.

## Что сделать до подачи

1. Страница https://royalhome.tj/privacy открывается, но в ней нет ни слова об Instagram и об удалении
   данных. Добавить два абзаца (ниже, «Текст для политики»). Это правка сайта, отдельная задача.
2. Кабинет приложения → Настройки → Основное: Privacy Policy URL и «Удаление данных» сейчас заглушки
   facebook.com. Заменить на `https://royalhome.tj/privacy`.
3. Успешный вызов по этому праву за последние 30 дней есть (CRM читает переписки каждые несколько минут).
4. Записать видео по сценарию ниже (1080p, мышью, английские субтитры, звук не нужен).
5. Подготовить проверяющему вход: отдельная учётная запись CRM только с разделом «Чаты». Свои пароли не
   давать. Если вход по СМС проверяющему недоступен, сказать об этом разработчику до подачи.

## Тексты для формы (на английском, вставить как есть)

**How will your app use instagram_manage_messages?**

> Royal Home is a real estate agency in Dushanbe, Tajikistan. Our app is our own internal CRM
> (crm.royalhome.tj). It is used only by our company for our own Instagram professional accounts.
> People who see our property listings send us Direct messages asking about price, location and viewings.
> With instagram_manage_messages our CRM receives these messages, shows each conversation to our staff in
> the Chats section, and sends the reply (written by a staff member or by our automated assistant, which
> hands the conversation over to a staff member) back to the same person in Instagram Direct.
> We only reply to people who wrote to us first, within the messaging window allowed by Meta. We do not
> send promotional or unsolicited messages and we do not sell or share the message data.

**Why is Advanced Access needed?**

> Our customers are members of the public who have no role in our app. Without Advanced Access we cannot
> reliably answer the people who message our business accounts.

**Instructions for the reviewer**

> 1. Open https://crm.royalhome.tj and sign in with the reviewer account given below.
> 2. Open "Чаты" (Chats).
> 3. From any Instagram account, send a Direct message to @royal.home.tj, for example "Hello, what is the
>    price of this apartment?".
> 4. The message appears in Chats within a few seconds.
> 5. Type a reply in the message box and press send. The reply arrives in Instagram Direct.
> The interface language is Russian; the screencast has English subtitles for every step.

## Сценарий видео (2–3 минуты)

1. CRM → Настройки → Каналы: «Подключить Meta», окно Meta с выдачей прав, где виден
   `instagram_manage_messages`, выбор Страницы и Instagram. Субтитр: «The business owner connects the
   company's own Instagram account».
2. Телефон (запись экрана): обычный профиль пишет в @royal.home.tj. Субтитр: «A customer sends a Direct
   message».
3. CRM → Чаты: сообщение появилось. Субтитр: «The message arrives in our CRM».
4. Сотрудник набирает ответ и отправляет. Субтитр: «A staff member replies».
5. Телефон: ответ пришёл. Субтитр: «The customer receives the reply in Instagram».

Не показывать в кадре номера и имена настоящих клиентов: использовать свой второй профиль.

## Текст для политики конфиденциальности (добавить на royalhome.tj/privacy)

> **Сообщения в Instagram и Facebook.** Если вы пишете нам в Instagram Direct или Messenger, мы получаем
> ваше имя пользователя и текст сообщений (и приложенные файлы), чтобы ответить вам и подобрать
> недвижимость. Ответить может сотрудник или автоматический помощник. Мы не продаём эти данные и не
> используем их для рекламы третьих лиц.
>
> **Удаление данных.** Чтобы удалить переписку и свои данные, напишите нам в тот же чат или на контакты
> агентства ниже со словами «удалите мои данные». Мы удалим их в течение 30 дней и сообщим об этом.

## Что может пойти не так

- Проверяющий не смог войти в CRM: самая частая причина отказа, проверить вход самим с чужого телефона.
- Видео без окна выдачи прав: откажут. Если «Подключить Meta» окна не показывает, записать окно выдачи
  прав системному пользователю в Business Suite и объяснить это в тексте.
- После подачи ничего в приложении не менять до ответа (ориентир по Nuqta: около 3 недель).
