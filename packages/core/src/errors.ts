export class CitePulseError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidInputError extends CitePulseError {
  constructor(message: string) {
    super("INVALID_INPUT", message, 400);
  }
}

export class OperationalFetchError extends CitePulseError {
  constructor(source: string, detail: string, timeout = false) {
    super(timeout ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE", `${source}: ${detail}`, timeout ? 504 : 502);
  }
}

export function publicError(error: unknown): CitePulseError {
  return error instanceof CitePulseError
    ? error
    : new CitePulseError("INTERNAL_ERROR", "Citation processing failed.", 500);
}

export function requirePaidCompletion(message: string): CitePulseError {
  return new CitePulseError("PAYMENT_REQUIRED", message, 402);
}
