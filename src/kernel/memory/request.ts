/** Typed business disposition crossing the controlled Harness boundary; contains no Core credentials. */
export class MemoryAuthorizationRequiredError extends Error {
  readonly code = 'MEMORY_AUTHORIZATION_REQUIRED';
  constructor(
    readonly decisionId: string,
    readonly deliveryId: string,
    readonly taskId: string,
    readonly assignmentId: string,
    readonly question: string,
    readonly disposition: 'pending' | 'rejected',
  ) {
    super(
      disposition === 'pending'
        ? 'Memory authorization requires a Router decision'
        : 'Memory access was declined by the owner',
    );
    this.name = 'MemoryAuthorizationRequiredError';
  }
}

export function isMemoryAuthorizationRequiredError(
  value: unknown,
): value is MemoryAuthorizationRequiredError {
  if (!value || typeof value !== 'object') return false;
  const error = value as Partial<MemoryAuthorizationRequiredError>;
  return (
    error.code === 'MEMORY_AUTHORIZATION_REQUIRED' &&
    typeof error.decisionId === 'string' &&
    typeof error.deliveryId === 'string' &&
    typeof error.taskId === 'string' &&
    typeof error.assignmentId === 'string' &&
    typeof error.question === 'string' &&
    (error.disposition === 'pending' || error.disposition === 'rejected')
  );
}
