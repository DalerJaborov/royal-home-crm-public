import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CleanInboxFilters } from "./CleanInboxFilters";
import { RoyalSelect, collectPickerOptions } from "../look/shell/RoyalSelect";

const accounts = [
  { id: "ig-one", title: "Royal Home", channel: "INSTAGRAM" },
  { id: "ig-two", title: "Royal Home Info", channel: "INSTAGRAM" },
  { id: "fb", title: "Royal Home", channel: "FACEBOOK" },
];
function fixture(overrides: Partial<Parameters<typeof CleanInboxFilters>[0]> = {}) {
  return { channels: ["INSTAGRAM", "WHATSAPP", "NEW_CHANNEL"], accounts, channel: undefined, accountId: undefined,
    onChannelChange: vi.fn(), onAccountChange: vi.fn(), ...overrides };
}
type SelectEl = ReactElement<{ onChange?: (value: string) => void; children?: ReactNode }>;
function selects(tree: ReactNode): SelectEl[] {
  const result: SelectEl[] = [];
  Children.forEach(tree, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return;
    if (child.type === RoyalSelect) result.push(child as SelectEl);
    result.push(...selects(child.props.children));
  });
  return result;
}

describe("Clean native inbox filters", () => {
  it("distinguishes two Instagram accounts and a same-name Facebook account using real channel metadata", () => {
    const html = renderToStaticMarkup(<CleanInboxFilters {...fixture()} />);
    expect(html).toContain("Канал переписки");
    expect(html).toContain("Аккаунт компании");
    // Варианты списка (в закрытом выборе их нет в разметке) — из тех же <option>.
    const [channels, accountList] = selects(CleanInboxFilters(fixture())).map((s) => collectPickerOptions(s.props.children).map((o) => o.label));
    expect(accountList).toEqual(expect.arrayContaining(["Instagram · Royal Home Info", "Instagram · Royal Home", "Facebook · Royal Home"]));
    expect(channels).toContain("New channel");
  });

  it("choosing a channel clears the mutually exclusive account filter", () => {
    const props = fixture({ accountId: "ig-one" });
    const select = selects(CleanInboxFilters(props))[0];
    select.props.onChange?.("WHATSAPP");
    expect(props.onChannelChange).toHaveBeenCalledExactlyOnceWith("WHATSAPP");
    expect(props.onAccountChange).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("all accounts resets the account and channel together without a fabricated account ID", () => {
    const props = fixture({ accountId: "ig-one", channel: "INSTAGRAM" });
    const select = selects(CleanInboxFilters(props))[1];
    select.props.onChange?.("");
    expect(props.onAccountChange).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(props.onChannelChange).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("preserves a selected account missing from refreshed metadata and offers a way to clear it", () => {
    const html = renderToStaticMarkup(<CleanInboxFilters {...fixture({ accounts: [], accountId: "previous-account" })} />);
    expect(html).toContain("Выбранный аккаунт");
    const accountList = collectPickerOptions(selects(CleanInboxFilters(fixture({ accounts: [], accountId: "previous-account" })))[1].props.children);
    expect(accountList.map((o) => o.value)).toContain("previous-account");
    expect(accountList.map((o) => o.label)).toContain("Все аккаунты");
  });

  it("does not add an unnecessary account selector when only one account exists", () => {
    const html = renderToStaticMarkup(<CleanInboxFilters {...fixture({ accounts: [accounts[0]] })} />);
    expect(html).not.toContain("Аккаунт компании");
  });
});
