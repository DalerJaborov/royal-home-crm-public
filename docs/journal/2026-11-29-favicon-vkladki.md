# Favicon вкладки: упрощённый знак (29.11.2026)

Жалоба владельца: «favicon уродливый» — облачная иконка приложения на 16 px превращалась в пятно.
Иконка приложения (PWA, apple-touch, splash) не тронута. Для вкладки: `apps/web/brand-src/favicon.svg`
(золотой мотив на светлой плитке, без облака). `npm run icons` рендерит из него `favicon-16.png`,
`favicon-32.png`, `favicon-32-dark.png`, `favicon.ico` (16+32+48, PNG внутри) и копирует `favicon.svg` в `public/`.
`index.html`: svg первым, затем png и ico; разделение по `prefers-color-scheme` убрано.
Precache service worker: в `globPatterns` добавлен `ico`. Тест: `src/faviconFiles.guard.test.ts`.

## Дополнение: тема браузера и поиск
`favicon.svg` сам меняется по `prefers-color-scheme` (тёмная плитка #1B2433, золото светлее); правила тёмной темы лежат
между `/*dark*/` и `/*/dark*/`, скрипт берёт их же для `favicon-32-dark.png` — второй копии цветов нет.
PNG-пара light/dark по `media` сохранена для браузеров без SVG-медиа. Для поиска (Google — кратно 48 px, Яндекс — png 120 или svg):
`favicon-48/96/120/192.png`, ссылки в `<head>`. Разделение по media вернули: прежнее «убрано» выше устарело.
