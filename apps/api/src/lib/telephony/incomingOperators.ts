import { REAL_CLIENTS_AGENT_WHERE } from "../trainee/eligibility.js";

/**
 * КТО ОПЕРАТОР ПРИЁМА НЕЗНАКОМЫХ ЗВОНКОВ — одно правило на всю телефонию (24.12.2026).
 *
 * Галочка «принимает незнакомые звонки» (`Agent.takesUnknownCalls`, 20.09.2026), учётка работает, не заморожена, есть
 * внутренний номер — и не стажёр: стажёру живые звонки клиентов не идут (режим «Стажёр», lib/trainee/eligibility.ts).
 * Читают: сверка очереди станции (agentIncomingReadiness.ts), здоровье АТС (stationHealth.ts), эталон настроек
 * (telephonyBaseline.ts). Раньше у каждого был свой список условий, и стажёр с галочкой считался оператором в двух из трёх.
 */
export const INCOMING_OPERATOR_WHERE = {
  takesUnknownCalls: true,
  isActive: true,
  frozenAt: null,
  sipExtension: { not: null },
  ...REAL_CLIENTS_AGENT_WHERE,
} as const;
