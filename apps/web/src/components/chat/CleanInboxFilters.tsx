import type { ConversationFilters, InboxAccount } from "../../hooks/useConversations";
import { channelMeta } from "../../lib/channelMeta";
import { RoyalSelect } from "../look/shell/RoyalSelect";

/** Presentation only: callbacks retain the inbox's existing filter semantics. */
export function CleanInboxFilters({ channels, accounts, channel, accountId, onChannelChange, onAccountChange, open }: {
  channels: string[];
  accounts: InboxAccount[];
  channel: ConversationFilters["channel"];
  accountId: ConversationFilters["accountId"];
  onChannelChange: (channel: ConversationFilters["channel"]) => void;
  onAccountChange: (accountId: ConversationFilters["accountId"]) => void;
  /** Раскрыто сразу — «Новый вид» кладёт фильтры в своё меню «Ещё» (18.11.2026). */
  open?: boolean;
}) {
  const account = accounts.find((item) => item.id === accountId);
  const summary = accountId
    ? account ? `${channelMeta(account.channel).label} · ${account.title}` : "Выбранный аккаунт"
    : channel ? channelMeta(channel).label : "Все каналы и аккаунты";
  return <details className="clean-inbox-filters" open={open}>
    <summary>Канал и аккаунт <span>{summary}</span></summary>
    <div className="grid gap-3">
    <label className="grid gap-1.5 text-sm font-medium">
      Канал переписки
      <RoyalSelect label="Канал переписки" className="ry-picker-field" value={channel ?? ""} onChange={(v) => {
        onChannelChange(v || undefined);
        onAccountChange(undefined);
      }}>
        <option value="">Все каналы</option>
        {channels.map((value) => <option value={value} key={value}>{channelMeta(value).label}</option>)}
      </RoyalSelect>
    </label>
    {(accounts.length > 1 || accountId) && <label className="grid gap-1.5 text-sm font-medium">
      Аккаунт компании
      <RoyalSelect label="Аккаунт компании" className="ry-picker-field" value={accountId ?? ""} onChange={(v) => {
        onAccountChange(v || undefined);
        onChannelChange(undefined);
      }}>
        <option value="">Все аккаунты</option>
        {accountId && !accounts.some((account) => account.id === accountId) && <option value={accountId}>Выбранный аккаунт</option>}
        {accounts.map((account) => <option value={account.id} key={account.id}>{channelMeta(account.channel).label} · {account.title}</option>)}
      </RoyalSelect>
    </label>}
    </div>
  </details>;
}
