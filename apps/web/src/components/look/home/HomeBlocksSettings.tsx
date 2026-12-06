import type { Role } from "@royal-home/shared";
import { useAuthStore } from "../../../store/auth";
import { useUiPrefs } from "../../../store/uiPrefs";
import { RhButton, RhSwitch } from "../ui";
import { useCan } from "../../../lib/permissions";
import { useDashboardHome } from "../../../lib/homeDashboard";
import { homeBlocksAllowed, homeBlockVisible, mergeHomeOrder } from "./core";
import { HOME_BLOCKS, homeLayoutFor, useHomeLayoutPrefs } from "./registry";
import { HOME_OPT_IN } from "./prefs";

/**
 * Профиль → Оформление → «Главная» (только «Новый вид», home-core 20.11.2026).
 *
 * Владелец: «что можно включать и отключить». Список блоков СВОЕЙ роли из реестра
 * (чужой роли блок сюда не попадает и на главную не добавляется), у каждого —
 * крупный переключатель и «выше/ниже». Переключается сразу (optimistic), сохраняется
 * в личных настройках (`home.blocks[роль]`, Agent.preferences) тем же путём, что тема.
 * Умолчание — всё включено, порядок реестра; «Вернуть как было» стирает свою запись.
 */
function Arrow({ up }: { up: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={up ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} />
    </svg>
  );
}

export function HomeBlocksSettings() {
  const role = useAuthStore((s) => s.agent?.role) as Role | undefined;
  const setHomeBlocks = useUiPrefs((s) => s.setHomeBlocks);
  const { order, hidden } = useHomeLayoutPrefs(role ?? "default");
  const can = useCan();
  // Главная руководителя с правом на отчёты (lib/homeDashboard) — блоки макета сверху: их и
  // выключают (пачка home2, 27.11.2026); «Аналитика» ниже не выключается — это ТЗ директора.
  const dashboardHome = useDashboardHome();
  if (!role) return null;
  // Только блоки, которые человеку вообще что-то рисуют: без нужного права блок пуст,
  // и выключатель для него был бы обманом (ревью #326).
  const blocks = homeBlocksAllowed(role, HOME_BLOCKS, homeLayoutFor(dashboardHome)).filter((block) => homeBlockVisible(block, role, can));
  if (blocks.length < 2) return null;
  const defaults = blocks.map((block) => block.id);
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const ids = mergeHomeOrder(defaults, order);
  const off = defaults.filter((id) => hidden.has(id));
  // Выключенные по умолчанию блоки (HOME_OPT_IN) — это исходное состояние, а не «настроено».
  const optInOff = (HOME_OPT_IN[role] ?? []).filter((id) => defaults.includes(id));
  const isInitialHidden = (hiddenIds: readonly string[]) =>
    hiddenIds.length === optInOff.length && optInOff.every((id) => hiddenIds.includes(id));
  const customized = !isInitialHidden(off) || ids.join("|") !== defaults.join("|");
  // Последний включённый блок не выключается: пустая главная — не выбор, а ошибка.
  const onCount = defaults.length - off.length;

  const save = (nextOrder: string[], nextHidden: string[]) => {
    const sameOrder = nextOrder.join("|") === defaults.join("|");
    // Исходное состояние — записи нет (и умолчания HOME_OPT_IN действуют). Запись без единого
    // поля не хранится, поэтому «включил выключенное по умолчанию, остальное как было» сохраняем
    // порядком целиком.
    setHomeBlocks(role, sameOrder && isInitialHidden(nextHidden) ? null : {
      ...(sameOrder && nextHidden.length > 0 ? {} : { order: nextOrder }),
      ...(nextHidden.length ? { hidden: nextHidden } : {}),
    });
  };
  const toggle = (id: string, on: boolean) => save(ids, on ? off.filter((x) => x !== id) : [...off, id]);
  const move = (index: number, by: -1 | 1) => {
    const next = [...ids];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item);
    save(next, off);
  };

  return (
    <section className="card" aria-labelledby="home-blocks-title">
      <div className="sec-h stack">
        <h2 id="home-blocks-title">Главная</h2>
        <span className="note">Какие блоки видно и в каком порядке</span>
      </div>
      <div className="ry-home-set" data-ry-section="home">
        <ol className="ry-home-set-list">
          {ids.map((id, index) => {
            const block = byId.get(id)!;
            const on = !hidden.has(id);
            return (
              <li key={id} className="ry-home-set-row" data-on={on ? "true" : "false"}>
                <span className="ry-home-set-name">{block.title}</span>
                <span className="ry-home-set-acts">
                  <button type="button" className="ry-home-set-move" aria-label={`Выше: ${block.title}`} disabled={index === 0} onClick={() => move(index, -1)}><Arrow up /></button>
                  <button type="button" className="ry-home-set-move" aria-label={`Ниже: ${block.title}`} disabled={index === ids.length - 1} onClick={() => move(index, 1)}><Arrow up={false} /></button>
                  <RhSwitch checked={on} label={block.title} disabled={on && onCount <= 1} onChange={(next) => toggle(id, next)} />
                </span>
              </li>
            );
          })}
        </ol>
        {customized && <RhButton variant="secondary" onClick={() => setHomeBlocks(role, null)}>Вернуть как было</RhButton>}
      </div>
    </section>
  );
}
