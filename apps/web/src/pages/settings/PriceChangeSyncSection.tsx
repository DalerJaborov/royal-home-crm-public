import { SwitchRow } from "../../components/Switch";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";

/**
 * «После смены цены» (28.12.2026, владелец: «когда цену меняешь, чтобы и в описании менялось, и в обложке, и в озвучке.
 * Все 3 момента должны быть всегда соблюдены»). Подпись постов и новая озвучка идут всегда; здесь — три рубильника
 * поверх: обложка, проверка через 15 минут и перемонтаж ролика, у которого цена нарисована на самой картинке.
 */
export function PriceChangeSyncSection() {
  const { data: settings, isError } = useSettings();
  const updateSettings = useUpdateSettings();
  const cover = settings?.priceChangeCoverRefreshEnabled ?? true;
  const check = settings?.priceChangeCheckEnabled ?? true;
  const remake = settings?.priceChangeAutoRemakeEnabled ?? true;
  if (isError && !settings) {
    return <section className="card"><p className="sub">Настройки «После смены цены» не загрузились. Обновите страницу.</p></section>;
  }

  return (
    <section className="card">
      <div className="sec-h stack">
        <h2>После смены цены</h2>
        <span className="note">Подпись к постам, сайт и новая озвучка обновляются всегда. Здесь то, что можно выключить.</span>
      </div>
      <SwitchRow
        title="Перерисовать обложку с новой ценой"
        on={cover}
        onToggle={() => updateSettings.mutate({ priceChangeCoverRefreshEnabled: !cover })}
        hint={cover
          ? "Через полминуты после смены цены обложка для соцсетей рисуется заново. Обложку, поставленную руками, CRM не трогает и подсказывает проверить её."
          : "Выключено: обложка остаётся со старой ценой, пока не нажмёте «Перерисовать обложку» в карточке."}
      />
      <SwitchRow
        title="Проверить через 15 минут, что всё обновилось"
        on={check}
        onToggle={() => updateSettings.mutate({ priceChangeCheckEnabled: !check })}
        hint={check
          ? "Если подпись, обложка или озвучка остались со старой ценой, тот, кто менял цену, и ответственный за объект получают одно уведомление со ссылкой на карточку, где у каждой строки есть кнопка."
          : "Выключено: CRM не проверяет и не напоминает. Строки «после смены цены» в карточке объекта всё равно видны."}
      />
      <SwitchRow
        title="Ролик с ценой на картинке — сразу монтажёру"
        on={remake}
        onToggle={() => updateSettings.mutate({ priceChangeAutoRemakeEnabled: !remake })}
        hint={remake
          ? "CRM смотрит кадры готового ролика. Если цена нарисована на самой картинке и она уже не та, ролик сам уходит монтажёру с новой ценой; исходники он берёт из прошлой передачи в чате. Новый ролик придёт на проверку, без одобрения он не выйдет."
          : "Выключено: ролик с прежней ценой на картинке остаётся, в карточке будет кнопка «Отправить на перемонтаж»."}
      />
    </section>
  );
}
