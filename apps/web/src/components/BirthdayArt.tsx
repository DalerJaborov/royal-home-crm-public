/**
 * Рисунки окна «День рождения» (29.11.2026): торт со свечой, шарики и конфетти — лёгкий SVG
 * без картинок и шрифтов. Цвета берутся из темы (кобальт, лайм, мята) и пары праздничных
 * акцентов; плавают только шарики, и только когда у человека не включено «меньше движения»
 * (правила анимации — в theme-2026-brand.css, раздел «ДЕНЬ РОЖДЕНИЯ»).
 */

/** Иллюстрация в шапке окна: торт посередине, по бокам шарики, вокруг конфетти. */
export function BirthdayHeroArt() {
  return (
    <svg className="bd-art" viewBox="0 0 220 150" role="presentation" aria-hidden="true" focusable="false">
      {/* конфетти */}
      <g className="bd-confetti">
        <rect x="14" y="18" width="9" height="4" rx="2" transform="rotate(28 18 20)" fill="#d5f28a" />
        <rect x="92" y="10" width="8" height="4" rx="2" transform="rotate(-35 96 12)" fill="#ffffff" />
        <rect x="150" y="14" width="9" height="4" rx="2" transform="rotate(50 154 16)" fill="#ffc9cf" />
        <rect x="200" y="30" width="8" height="4" rx="2" transform="rotate(-20 204 32)" fill="#d5f28a" />
        <circle cx="62" cy="14" r="3" fill="#cfc6f5" />
        <circle cx="130" cy="30" r="2.5" fill="#d5f28a" />
        <circle cx="12" cy="86" r="3" fill="#ffffff" />
        <circle cx="206" cy="96" r="3" fill="#cfc6f5" />
        <path d="M178 12l2.2 5.2 5.2 2.2-5.2 2.2L178 27l-2.2-5.4-5.2-2.2 5.2-2.2z" fill="#fff3b0" />
        <path d="M40 58l1.6 3.8 3.8 1.6-3.8 1.6L40 69l-1.6-4-3.8-1.6 3.8-1.6z" fill="#ffffff" />
      </g>

      {/* шарики */}
      <g className="bd-balloon bd-b1">
        <path d="M34 78c-3 14 6 22 4 40" fill="none" stroke="#ffffff" strokeOpacity=".55" strokeWidth="1.5" strokeLinecap="round" />
        <ellipse cx="32" cy="58" rx="15" ry="19" fill="#d5f28a" />
        <ellipse cx="26" cy="51" rx="4" ry="6" fill="#ffffff" fillOpacity=".5" />
        <path d="M32 77l-3 5h6z" fill="#b6dc66" />
      </g>
      <g className="bd-balloon bd-b2">
        <path d="M56 70c4 16-2 28 2 48" fill="none" stroke="#ffffff" strokeOpacity=".55" strokeWidth="1.5" strokeLinecap="round" />
        <ellipse cx="54" cy="46" rx="13" ry="17" fill="#cfc6f5" />
        <ellipse cx="49" cy="40" rx="3.4" ry="5.4" fill="#ffffff" fillOpacity=".5" />
        <path d="M54 63l-2.6 4.4h5.2z" fill="#aea2e6" />
      </g>
      <g className="bd-balloon bd-b3">
        <path d="M188 74c-4 14 4 26 0 44" fill="none" stroke="#ffffff" strokeOpacity=".55" strokeWidth="1.5" strokeLinecap="round" />
        <ellipse cx="188" cy="54" rx="15" ry="19" fill="#ffc9cf" />
        <ellipse cx="182" cy="47" rx="4" ry="6" fill="#ffffff" fillOpacity=".5" />
        <path d="M188 73l-3 5h6z" fill="#f1a5ad" />
      </g>

      {/* торт */}
      <ellipse cx="110" cy="136" rx="52" ry="7" fill="#0a2a73" fillOpacity=".35" />
      <rect x="64" y="96" width="92" height="38" rx="10" fill="#d9f3e2" />
      <path d="M64 108c8 8 14-2 23 4s14-4 23 3 15-3 23 3 15-3 23 2v-8c0-6-4-10-10-10H74c-6 0-10 4-10 10z" fill="#ffffff" />
      <rect x="78" y="70" width="64" height="30" rx="9" fill="#ffc9cf" />
      <path d="M78 82c7 7 12-2 19 3s12-3 19 2 12-3 19 2 6 0 7-2v-5c0-5-4-9-9-9H87c-5 0-9 4-9 9z" fill="#ffffff" />
      <circle cx="92" cy="122" r="3" fill="#1d5fe0" />
      <circle cx="110" cy="124" r="3" fill="#d5f28a" />
      <circle cx="128" cy="122" r="3" fill="#1d5fe0" />
      <rect x="107.5" y="46" width="5" height="24" rx="2.5" fill="#d5f28a" />
      <path d="M107.5 56h5M107.5 62h5" stroke="#ffffff" strokeOpacity=".7" strokeWidth="1.5" />
      <path className="bd-flame" d="M110 28c5 6 7 10 7 13a7 7 0 0 1-14 0c0-3 2-7 7-13z" fill="#ffd966" />
      <path d="M110 35c2.4 3 3 5 3 6.6a3 3 0 0 1-6 0c0-1.6.6-3.6 3-6.6z" fill="#fff3b0" />
    </svg>
  );
}

/** Маленький торт для живого превью даты. */
export function BirthdayCakeIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="26" height="26" viewBox="0 0 26 26" role="presentation" aria-hidden="true" focusable="false">
      <rect x="4" y="14" width="18" height="9" rx="3" fill="currentColor" fillOpacity=".22" />
      <rect x="7" y="9" width="12" height="7" rx="2.5" fill="currentColor" fillOpacity=".4" />
      <path d="M4 17.5c2 1.8 3.4-.4 5.4 1s3.6-1 5.6 0 3.6-1 5.6.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="12" y="4.5" width="2" height="5" rx="1" fill="currentColor" />
      <path d="M13 1.5c1.3 1.5 1.8 2.5 1.8 3.2a1.8 1.8 0 0 1-3.6 0c0-.7.5-1.7 1.8-3.2z" fill="currentColor" fillOpacity=".8" />
    </svg>
  );
}

/** Галочка для экрана «Запомнили». */
export function BirthdayDoneIcon() {
  return (
    <svg className="bd-done-ic" width="64" height="64" viewBox="0 0 64 64" role="presentation" aria-hidden="true" focusable="false">
      <circle cx="32" cy="32" r="30" fill="currentColor" fillOpacity=".14" />
      <circle className="bd-done-ring" cx="32" cy="32" r="22" fill="currentColor" />
      <path className="bd-done-tick" d="M22 33.5l7 7 13.5-15" fill="none" stroke="var(--pill-ink, #fff)" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
