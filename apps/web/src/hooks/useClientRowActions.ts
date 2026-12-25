import { useState } from "react";
import { useCan } from "../lib/permissions";
import { useAuthStore } from "../store/auth";
import { useAcceptLead, useDeclineLead, useRestoreClient, useRequestRestoreClient } from "./useClients";
import type { Client } from "../types";

/** Shared row workflow; each surface retains its own markup and list query policy. */
export function useClientRowActions(client: Client) {
  const me = useAuthStore((s) => s.agent);
  const canRestore = useCan()("clients.delete");
  const restoreClient = useRestoreClient();
  const requestRestore = useRequestRestoreClient();
  const acceptLead = useAcceptLead(client.id);
  const declineLead = useDeclineLead(client.id);
  const [restoreRequested, setRestoreRequested] = useState(false);
  const [confirmDecline, setConfirmDecline] = useState(false);
  const isTrashed = !!client.deletedAt;
  const isOther = client.kind === "OTHER";
  const pending = !!client.pendingAcceptance && !isOther;
  // Просроченная заявка (escalatedAt) кнопку НЕ теряет (25.12.2026, жалоба агента «почему нельзя
  // принять?»): пока карточка числится за агентом, сервер приём разрешает (lib/leadAccept.ts), и в
  // самой карточке и на «Сегодня» кнопка есть. Список обязан отвечать так же.
  const canAcceptRow = pending && me?.role === "AGENT" && client.assignedAgentId === me.id;
  const canCall = !isTrashed && !pending && !canAcceptRow && !!client.phone;

  function acceptClient() {
    acceptLead.mutate();
  }
  function restore() {
    restoreClient.mutate(client.id);
  }
  function requestRestoration() {
    requestRestore.mutate(client.id, { onSuccess: () => setRestoreRequested(true) });
  }
  function confirmRejection() {
    setConfirmDecline(false);
    declineLead.mutate();
  }

  return { isTrashed, isOther, pending, canRestore, canAcceptRow, canCall, restoreClient, requestRestore, acceptLead, declineLead, restoreRequested, confirmDecline, setConfirmDecline, acceptClient, restore, requestRestoration, confirmRejection };
}
