import type { EndtreeResult } from './types';

/**
 * - `EINVAL` - bad argument (pid, signal, timeout, or options that are not an object)
 * - `EPERM` - not allowed to signal some processes (owned by another user); `pids` lists them
 * - `ETIMEDOUT` - processes were still running when the wait ended; `pids` lists them
 * - `ELIST` - the process list could not be read (`ps` / PowerShell / `wmic` missing or failing)
 */
export type EndtreeErrorCode = 'EINVAL' | 'EPERM' | 'ETIMEDOUT' | 'ELIST';

export class EndtreeError extends Error {
  readonly code: EndtreeErrorCode;
  /** The pids the error is about (for `EPERM` and `ETIMEDOUT`). */
  readonly pids: number[];
  /** What had been done when the error happened (for `EPERM` and `ETIMEDOUT`). */
  readonly result: EndtreeResult | undefined;

  constructor(
    code: EndtreeErrorCode,
    message: string,
    details: { pids?: number[]; result?: EndtreeResult; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = 'EndtreeError';
    this.code = code;
    this.pids = details.pids ?? [];
    this.result = details.result;
  }
}
