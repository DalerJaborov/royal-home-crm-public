// Без импортов: этот файл читает дверь записи db.ts (lib/trainee/trainingScope.ts), цикла с db.ts быть не должно.
/**
 * Стажёр не заводит настоящих клиентов (решение 29.11, ревью): живой номер, набранный стажёром, не
 * стирается молча, а запись отказывается с понятным текстом. Учебные карточки (номер +000…) появляются
 * только в тренировке. Ошибку бросает дверь записи db.ts; app.ts отвечает 403, Шабнам говорит текст.
 */
export const TRAINEE_REAL_CLIENT_REFUSAL = "Стажёр не заводит настоящих клиентов, передайте клиента РОП.";

export class TraineeRealClientError extends Error {
  readonly code = "TRAINEE_REAL_CLIENT";
  constructor(message = TRAINEE_REAL_CLIENT_REFUSAL) {
    super(message);
    this.name = "TraineeRealClientError";
  }
}

