import { descendantsWith, endtreeWith, processTreeWith } from './core';
import { EndtreeError, type EndtreeErrorCode } from './errors';
import { nodeEnv } from './system';
import type { EndtreeOptions, EndtreeResult, ProcessNode, Signal, SignalName } from './types';

export type { EndtreeErrorCode, EndtreeOptions, EndtreeResult, ProcessNode, Signal, SignalName };
export { EndtreeError };

/**
 * Sends a signal (default `SIGTERM`) to `pid` and every process descended from it, then
 * waits for them to exit. Anything still running after `timeout` (default 5000 ms) gets `SIGKILL`.
 *
 * Resolves with what was signalled. A pid that is not running resolves with `signalled: []`.
 * Rejects with an `EndtreeError`: `EINVAL` for bad arguments, `EPERM` if some processes belong
 * to another user, `ETIMEDOUT` if processes survive, `ELIST` if processes cannot be listed.
 *
 * ```js
 * await endtree(child.pid)
 * await endtree(pid, { signal: 'SIGINT', timeout: 10_000 })
 * ```
 */
export function endtree(pid: number, options?: EndtreeOptions): Promise<EndtreeResult> {
  return endtreeWith(nodeEnv, pid, options);
}

/** Pids of every process descended from `pid` (not `pid` itself), parents before children. `[]` if `pid` is not running. */
export function descendants(pid: number): Promise<number[]> {
  return descendantsWith(nodeEnv, pid);
}

/** `pid` and its descendants as a nested tree, or `null` if `pid` is not running. */
export function processTree(pid: number): Promise<ProcessNode | null> {
  return processTreeWith(nodeEnv, pid);
}

type Endtree = typeof endtree & {
  endtree: typeof endtree;
  descendants: typeof descendants;
  processTree: typeof processTree;
  EndtreeError: typeof EndtreeError;
};

const api: Endtree = Object.assign(
  (pid: number, options?: EndtreeOptions) => endtree(pid, options),
  { endtree, descendants, processTree, EndtreeError },
);

export default api;
