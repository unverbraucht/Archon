import type { ProviderFailure, ProviderFailureClass, ResultChunk } from '@archon/provider-contract';

/** Structured error carrying a contract failure class derived from a non-prose signal. */
export class AgyClassifiedError extends Error {
  constructor(
    readonly failureClass: ProviderFailureClass,
    message: string,
    readonly errorSubtype = 'agy_error'
  ) {
    super(message);
    this.name = 'AgyClassifiedError';
  }
}

export function failureClassOfThrown(error: unknown): ProviderFailureClass {
  return error instanceof AgyClassifiedError ? error.failureClass : 'unknown';
}

export function failureResult(
  failureClass: ProviderFailureClass,
  errorSubtype: string,
  evidence: string | undefined,
  resetAt?: string
): ResultChunk {
  const failure: ProviderFailure = {
    class: failureClass,
    evidence: evidence?.trim() || errorSubtype,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
  return {
    type: 'result',
    isError: true,
    errorSubtype,
    errors: [failure.evidence],
    failure,
  };
}
