import { prisma } from "../db.js";
import { STAFF_TOOL_NAMES } from "../ai/assistant/tools/staffToolNames.js";

/**
 * ДИРЕКТОР УПРАВЛЯЕТ ЧЕРЕЗ ШАБНАМ — ОБЩИЕ СТЕНЫ (29.11.2026, решения владельца).
 *
 * Класс «админ-действий» — всё, чем директор/админ меняет команду и Настройки через Шабнам.
 * Здесь одна дверь на три правила, которые зовёт брокер (lib/assistantActions.ts) и сборка хода:
 *  1. Общий рубильник `directorShabnamAdminEnabled` (вкл по умолчанию). Выключен — карточка не
 *     создаётся и не исполняется. Сама Шабнам его не переключает (FORBIDDEN_SWITCH_PATTERNS).
 *  2. Не больше ADMIN_DANGEROUS_PER_HOUR опасных действий в час на человека (владелец: «10», было 5
 *     в плане). Счёт — по базе (AssistantAction EXECUTED за час), не в памяти: рестарт не обнуляет.
 *  3. На ходах с чужим текстом (файл, его подпись/расшифровка, пересылка) класс скрыт целиком —
 *     команда управления только собственными словами (attachedFileHiddenTools, readOnly пересылки).
 */

/**
 * Отказ стены. Свой класс: брокер (lib/assistantActions.ts) импортирует этот модуль, и обратный импорт
 * замкнул бы круг (сторож audit:deps). Брокер переводит отказ в свою ошибку сам.
 */
export class AdminActionRefusal extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

/** Записи раздела «Команда» (чтение — list/get/staff_now — сюда не входит). */
const STAFF_READ = new Set(["list_staff", "get_staff_card", "staff_now"]);

/** Новые инструменты директора дописываются сюда; сверку держит tests/assistant-admin-guard.test.ts. */
export const EXTRA_ADMIN_TOOL_NAMES = [
  "set_switch",
  "decide_request",
  "resolve_error",
  "set_switch_by_meaning",
  "invite_to_group",
  "remove_from_group",
  "pin_group_message",
  "delete_group_messages",
  "resend_newcomer_links",
  "send_academy_invite",
] as const;

export const ADMIN_TOOL_NAMES: readonly string[] = [
  ...STAFF_TOOL_NAMES.filter((name) => !STAFF_READ.has(name)),
  ...EXTRA_ADMIN_TOOL_NAMES,
];
const ADMIN_SET = new Set(ADMIN_TOOL_NAMES);

/** Опасное = необратимое или бьющее по людям: идёт в часовой лимит. */
export const ADMIN_DANGEROUS_TOOL_NAMES: readonly string[] = [
  // Тратят СМС или выдают ключ входа (ревью 29.11.2026).
  "create_staff",
  "issue_staff_telegram_link",
  "resend_newcomer_links",
  // Ссылка в Академию — доступ к урокам компании (24.12.2026).
  "send_academy_invite",
  // Ссылка в группу — это доступ к переписке команды (ревью 29.11.2026, М3).
  "invite_to_group",
  "delete_staff",
  "update_staff",
  "set_staff_permissions",
  "freeze_staff",
  "handover_staff_work",
  "reset_staff_2fa",
  "unlink_staff_telegram",
  "logout_staff_everywhere",
  "offboard_staff",
  "remove_from_group",
  "set_switch",
  "set_switch_by_meaning",
];
const DANGEROUS_SET = new Set(ADMIN_DANGEROUS_TOOL_NAMES);

/**
 * Явно БЕЗОПАСНЫЕ админ-действия (обратимые, не тратят деньги и не дают доступа). Каждое админ-действие обязано
 * стоять ровно в одном из двух списков — новый инструмент без решения не пройдёт сторож
 * (tests/assistant-admin-guard.test.ts, «каждый инструмент помечен»).
 */
export const ADMIN_SAFE_TOOL_NAMES: readonly string[] = [
  "unfreeze_staff",
  "revert_staff_handover",
  "pause_staff_leads",
  "resume_staff_leads",
  "transfer_property",
  "reset_staff_login_block",
  "decide_request",
  "resolve_error",
  "pin_group_message",
  "delete_group_messages",
];

export const ADMIN_DANGEROUS_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;

export const isAdminTool = (tool: string): boolean => ADMIN_SET.has(tool);
export const isDangerousAdminTool = (tool: string): boolean => DANGEROUS_SET.has(tool);

/** Рубильник компании; нет строки Настроек — включён (как @default в схеме). Без кэша: со следующего нажатия. */
export async function directorShabnamAdminEnabled(): Promise<boolean> {
  const row = await prisma.settings.findUnique({ where: { id: "singleton" }, select: { directorShabnamAdminEnabled: true } });
  return row?.directorShabnamAdminEnabled !== false;
}

type CountDb = Pick<typeof prisma, "assistantAction">;

async function assertUnderHourlyLimit(db: CountDb, agentId: string, now: Date): Promise<void> {
  // Захваченные (CONFIRMED, исполняются сейчас) тоже в счёт: иначе два одновременных нажатия прошли бы оба.
  // Отменённые (UNDONE) и упавшие (FAILED) — тоже: «сделал и откатил» десять раз — те же десять опасных нажатий (М3).
  const done = await db.assistantAction.count({
    where: { agentId, tool: { in: [...ADMIN_DANGEROUS_TOOL_NAMES] }, status: { in: ["EXECUTED", "CONFIRMED", "UNDONE", "FAILED"] }, confirmedAt: { gt: new Date(now.getTime() - HOUR_MS) } },
  });
  if (done >= ADMIN_DANGEROUS_PER_HOUR) {
    throw new AdminActionRefusal(429, "ADMIN_RATE_LIMIT", `За последний час уже ${done} опасных действий через Шабнам (предел ${ADMIN_DANGEROUS_PER_HOUR}). Подождите или сделайте в CRM`);
  }
}

/**
 * Проверка брокера перед карточкой и перед исполнением — в ЛЮБОМ канале помощницы (Telegram и чат CRM, ревью
 * 29.11.2026: раньше стена стояла только в Telegram). Кнопки экранов CRM (REST) сюда не ходят: это запасная дверь
 * «сделайте в CRM» со своими правами и подтверждением личности.
 */
export async function assertAdminActionAllowed(
  tool: string,
  actor: { agentId: string; channel: string },
  now: Date = new Date(),
): Promise<void> {
  if (!isAdminTool(tool)) return;
  if (!(await directorShabnamAdminEnabled())) {
    throw new AdminActionRefusal(403, "ADMIN_DISABLED", "Управление сотрудниками и настройками через Шабнам выключено в Настройках. Сделайте это на экране CRM");
  }
  if (!isDangerousAdminTool(tool)) return;
  await assertUnderHourlyLimit(prisma, actor.agentId, now);
}

/**
 * «Проверил предел и захватил» — атомарно (ревью 29.11.2026: count→execute давал 11–12 при одновременных нажатиях).
 * Замок на сотрудника (pg_advisory_xact_lock) держится до конца транзакции, внутри неё — пересчёт и захват строки.
 */
export async function claimUnderAdminLimit<T>(
  tool: string,
  agentId: string,
  now: Date,
  claim: (db: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
  if (!isDangerousAdminTool(tool)) return claim(prisma as never);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`admin-limit:${agentId}`}))::text`;
    await assertUnderHourlyLimit(tx, agentId, now);
    return claim(tx);
  });
}

/** Исходная фраза для журнала: собственные слова, первые 300 знаков. */
export function sourceTextForAudit(text: string | undefined | null): string | undefined {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 300) : undefined;
}
