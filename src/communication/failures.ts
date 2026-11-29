/** Trusted transport conclusions. HTTP status alone never proves a peer is permanently gone. */
export type CommunicationFailureKind = 'retryable' | 'blocked' | 'permanent';

export interface CommunicationFailure {
  kind: CommunicationFailureKind;
  /** Public diagnostic code only, never a raw exception, URL or credential. */
  code: string;
}

export interface CommunicationDeliveryFailure extends CommunicationFailure {
  at: string;
  stage: 'preflight' | 'transport' | 'configuration';
}

const safeCode = (value: string): string =>
  /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'TRANSPORT_FAILURE';

/** A configured transport may explicitly certify a permanent target failure. */
export class CommunicationTransportError extends Error implements CommunicationFailure {
  readonly kind: CommunicationFailureKind;
  readonly code: string;

  constructor(failure: CommunicationFailure) {
    const code = safeCode(failure.code);
    super(code);
    this.name = 'CommunicationTransportError';
    if (!['retryable', 'blocked', 'permanent'].includes(failure.kind))
      throw new Error('Invalid communication failure kind');
    this.kind = failure.kind;
    this.code = code;
  }
}

export function transportFailure(error: unknown): CommunicationFailure {
  return error instanceof CommunicationTransportError
    ? { kind: error.kind, code: error.code }
    : { kind: 'retryable', code: 'TRANSPORT_UNAVAILABLE' };
}

/** Ambiguous 404/410 responses are not treated as proof that an Agent was deleted. */
export function httpTransportFailure(status: number): CommunicationTransportError {
  const retryable = status >= 500 || [404, 408, 409, 425, 429].includes(status);
  return new CommunicationTransportError({
    kind: retryable ? 'retryable' : 'blocked',
    code: `HTTP_${status}`,
  });
}
