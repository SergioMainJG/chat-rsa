/** Messages between `WorkerPasswordStrengthMeter` and its worker. */
export type StrengthReply = {
  readonly id: number;
  readonly score: number;
};

export type StrengthRequest = {
  readonly id: number;
  readonly password: string;
  readonly userInputs: readonly string[];
};

export function isStrengthReply(value: unknown): value is StrengthReply {
  return isRecord(value) && typeof value.id === 'number' && typeof value.score === 'number';
}

export function isStrengthRequest(value: unknown): value is StrengthRequest {
  return (
    isRecord(value) &&
    typeof value.id === 'number' &&
    typeof value.password === 'string' &&
    Array.isArray(value.userInputs) &&
    value.userInputs.every((input) => typeof input === 'string')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
