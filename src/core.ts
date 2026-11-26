import { constants } from 'node:os';
import { EndtreeError } from './errors';
import type { Proc } from './parse';
import { collect, errorCode, exists, listProcesses, sameProcess, stillRunning, type Env, type Table } from './system';
import type { EndtreeOptions, EndtreeResult, ProcessNode, Signal } from './types';

/** How long to wait for processes to disappear after SIGKILL before giving up. */
export const KILL_GRACE = 2000;
/** Discovery rounds while freezing; a frozen tree is complete after two, so this is generous. */
const MAX_ROUNDS = 10;

const signals = constants.signals as Record<string, number>;
const SIGKILL = signals.SIGKILL ?? 9;
/** Freezing with SIGSTOP + SIGCONT would cancel these signals, so they are sent without freezing. */
const JOB_CONTROL = new Set(['SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGCONT']);
const JOB_CONTROL_NUMBERS = new Set([...JOB_CONTROL].map((s) => signals[s]).filter((n) => n !== undefined));

const isKill = (signal: Signal) => signal === 'SIGKILL' || signal === SIGKILL;
const isJobControl = (signal: Signal) =>
  typeof signal === 'string' ? JOB_CONTROL.has(signal) : JOB_CONTROL_NUMBERS.has(signal);

const describe = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : String(value));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 'es'}`;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Only real positive integers: no strings, so nothing can ever reach a command line unchecked. */
export function validatePid(pid: unknown): asserts pid is number {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new EndtreeError('EINVAL', `pid must be a positive integer, got ${describe(pid)}`);
  }
}

interface Settings {
  signal: Signal;
  includeRoot: boolean;
  wait: boolean;
  timeout: number;
  escalate: boolean;
}

function settings(options: EndtreeOptions = {}): Settings {
  if (options === null || typeof options !== 'object') {
    throw new EndtreeError('EINVAL', `options must be an object, got ${describe(options)}`);
  }
  const { signal = 'SIGTERM', includeRoot = true, wait = true, timeout = 5000, escalate = true } = options;
  const validSignal =
    typeof signal === 'string'
      ? Object.prototype.hasOwnProperty.call(signals, signal)
      : typeof signal === 'number' && signal > 0 && Object.values(signals).includes(signal);
  if (!validSignal) throw new EndtreeError('EINVAL', `unknown signal ${describe(signal)}`);
  if (typeof timeout !== 'number' || Number.isNaN(timeout) || timeout < 0) {
    throw new EndtreeError('EINVAL', `timeout must be a number of milliseconds >= 0, got ${describe(timeout)}`);
  }
  return { signal, includeRoot: !!includeRoot, wait: !!wait, timeout, escalate: !!escalate };
}

/** A process to start from, optionally with the identity it had when we last saw it. */
type Root = { pid: number; id?: string | undefined };

interface Sent {
  /** No root was running. */
  missing: boolean;
  signalled: number[];
  /** The processes that were signalled, with their identity, for the wait. */
  procs: Proc[];
  alreadyExited: number[];
  denied: number[];
}

const rootIsLive = (table: Table, root: Root) => {
  const now = table.get(root.pid);
  return !!now && !now.zombie && sameProcess(root as Proc, now);
};

/**
 * POSIX: freeze, collect, signal, thaw.
 *
 * 1. Take a snapshot of the process table and find the tree.
 * 2. SIGSTOP every member, parents first. A stopped process cannot fork, and since its
 *    children are not orphaned (their parent is still alive, just stopped) they keep
 *    pointing at it.
 * 3. Take another snapshot to catch children forked between the snapshot and the stop.
 *    Repeat until nothing new shows up (normally one extra round).
 * 4. Send the signal to every member, deepest first, then SIGCONT them all so they can act on it.
 *
 * Without freezing, killing a parent first lets its children be re-parented to init before
 * they are found, and killing children first lets a supervisor respawn them.
 */
async function sendPosix(env: Env, roots: Root[], signal: Signal, includeRoot: boolean): Promise<Sent> {
  const freeze = !isJobControl(signal);
  const members = new Map<number, Proc>();
  const order: number[] = [];
  const frozen = new Set<number>();
  const alreadyExited: number[] = [];

  const thaw = () => {
    for (const pid of frozen) {
      try {
        env.kill(pid, 'SIGCONT');
      } catch {
        // already gone
      }
    }
    frozen.clear();
  };
  const removeExitHook = freeze ? env.onExit(thaw) : () => {};

  const sent: Sent = { missing: false, signalled: [], procs: [], alreadyExited, denied: [] };
  let self: Proc | undefined;
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const table = await listProcesses(env);
      let seeds: number[];
      if (round === 0) {
        seeds = roots.filter((r) => rootIsLive(table, r)).map((r) => r.pid);
        if (!seeds.length) {
          sent.missing = true;
          return sent;
        }
      } else {
        for (const [pid, proc] of members) {
          const now = table.get(pid);
          if (now && !now.zombie && sameProcess(proc, now)) continue;
          // Exited, or the pid now belongs to someone else: let go of it.
          if (frozen.delete(pid) && now && !now.zombie) {
            try {
              env.kill(pid, 'SIGCONT');
            } catch {
              // gone
            }
          }
          members.delete(pid);
          alreadyExited.push(pid);
        }
        seeds = [...members.keys()];
      }
      const fresh = collect(table, seeds).filter((pid) => !members.has(pid));
      if (!fresh.length) break;
      for (const pid of fresh) {
        members.set(pid, table.get(pid)!);
        order.push(pid);
        if (freeze && pid !== env.pid) {
          try {
            env.kill(pid, 'SIGSTOP');
            frozen.add(pid);
          } catch {
            // EPERM / ESRCH: reported when the real signal is sent
          }
        }
      }
      if (!freeze) break;
    }

    const rootPids = new Set(roots.map((r) => r.pid));
    const targets = order.filter((pid) => members.has(pid) && (includeRoot || !rootPids.has(pid))).reverse();
    for (const pid of targets) {
      if (pid === env.pid) self = members.get(pid);
      else deliver(env, members.get(pid)!, signal, sent);
    }
  } finally {
    thaw();
    removeExitHook();
  }
  // Our own process goes last, after everything else is signalled and thawed.
  if (self) deliver(env, self, signal, sent);
  return sent;
}

function deliver(env: Env, proc: Proc, signal: Signal, sent: Sent) {
  try {
    env.kill(proc.pid, signal);
    sent.signalled.push(proc.pid);
    sent.procs.push(proc);
  } catch (e) {
    if (errorCode(e) === 'EPERM') sent.denied.push(proc.pid);
    else sent.alreadyExited.push(proc.pid);
  }
}

/** Runs taskkill on up to 100 pids at a time. Returns true if every run exited with 0. */
async function taskkill(env: Env, pids: number[], force: boolean): Promise<boolean> {
  const system32 = `${process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'}\\System32`;
  let ok = true;
  for (let i = 0; i < pids.length; i += 100) {
    const args = ['/T', ...(force ? ['/F'] : []), ...pids.slice(i, i + 100).flatMap((pid) => ['/PID', String(pid)])];
    let code = -1;
    for (const file of [`${system32}\\taskkill.exe`, 'taskkill.exe']) {
      try {
        code = (await env.exec(file, args)).code;
        break;
      } catch {
        // not found there, try the next one
      }
    }
    if (code !== 0) ok = false;
  }
  return ok;
}

/**
 * Windows: there are no signals, and processes cannot be frozen from outside without native
 * code. The tree is listed first (for the report, `includeRoot: false`, and to find processes
 * later), then `taskkill /T` ends it. Without `SIGKILL`, taskkill is first run without `/F`,
 * which asks windowed programs to close; if any process refuses (console programs always do)
 * it is run again with `/F`. After a forced kill, any listed process still running (same pid
 * and same creation time) is terminated directly.
 */
async function sendWindows(env: Env, roots: Root[], signal: Signal, includeRoot: boolean): Promise<Sent> {
  const sent: Sent = { missing: false, signalled: [], procs: [], alreadyExited: [], denied: [] };
  let table: Table | undefined;
  try {
    table = await listProcesses(env);
  } catch (e) {
    if (!includeRoot) throw e; // the children cannot be found without a process list
  }

  let members: Proc[];
  let targets: number[];
  if (table) {
    const t = table;
    const live = roots.filter((r) => rootIsLive(t, r));
    if (!live.length) {
      sent.missing = true;
      return sent;
    }
    const rootPids = new Set(live.map((r) => r.pid));
    members = collect(t, [...rootPids]).filter((pid) => includeRoot || !rootPids.has(pid)).map((pid) => t.get(pid)!);
    targets = includeRoot ? [...rootPids] : members.filter((p) => rootPids.has(p.ppid)).map((p) => p.pid);
  } else {
    members = roots.filter((r) => exists(env, r.pid)).map((r) => ({ pid: r.pid, ppid: 0, zombie: false }));
    if (!members.length) {
      sent.missing = true;
      return sent;
    }
    targets = members.map((p) => p.pid);
  }
  if (!targets.length) return sent;

  let force = isKill(signal);
  if (!force && !(await taskkill(env, targets, false))) force = true;
  if (force) {
    await taskkill(env, targets, true);
    // Anything still running: terminate it directly, but only after re-checking that it is
    // the same process (Windows reuses pids quickly), which needs the process list.
    for (const proc of table ? await stillRunning(env, members) : []) {
      try {
        env.kill(proc.pid, 'SIGKILL');
      } catch (e) {
        if (errorCode(e) === 'EPERM') sent.denied.push(proc.pid);
      }
    }
  }
  const reversed = [...members].reverse();
  sent.signalled = reversed.map((p) => p.pid).filter((pid) => !sent.denied.includes(pid));
  sent.procs = reversed.filter((p) => !sent.denied.includes(p.pid));
  return sent;
}

const send = (env: Env, roots: Root[], signal: Signal, includeRoot: boolean) =>
  env.platform === 'win32' ? sendWindows(env, roots, signal, includeRoot) : sendPosix(env, roots, signal, includeRoot);

/** Polls until all `procs` are gone or `timeout` ms pass. Returns the ones still running. */
async function waitForExit(env: Env, procs: Proc[], timeout: number): Promise<Proc[]> {
  const deadline = Date.now() + timeout;
  let step = 10;
  let running = procs;
  for (;;) {
    running = await stillRunning(env, running, true);
    if (!running.length) return running;
    const left = deadline - Date.now();
    if (left <= 0) return stillRunning(env, running);
    await sleep(Math.min(step, left));
    step = Math.min(step * 2, 100);
  }
}

export async function endtreeWith(env: Env, pid: number, options?: EndtreeOptions): Promise<EndtreeResult> {
  validatePid(pid);
  const opts = settings(options);
  const result: EndtreeResult = { pid, signal: opts.signal, signalled: [], killed: [], alreadyExited: [] };

  const denied = (pids: number[]) =>
    new EndtreeError(
      'EPERM',
      `Not permitted to signal ${plural(pids.length, 'process')} in the tree of ${pid} (${pids.join(', ')}); ` +
        `they probably belong to another user. ${result.signalled.length} other(s) were signalled.`,
      { pids, result },
    );

  const first = await send(env, [{ pid }], opts.signal, opts.includeRoot);
  if (first.missing) {
    result.alreadyExited.push(pid);
    return result;
  }
  result.signalled = first.signalled;
  result.alreadyExited = first.alreadyExited;
  if (first.denied.length) throw denied(first.denied);
  if (!opts.wait || !first.procs.length) return result;

  let running = await waitForExit(env, first.procs, opts.timeout);
  let after = `${opts.timeout} ms`;
  if (running.length && opts.escalate && !isKill(opts.signal)) {
    const second = await send(env, running, 'SIGKILL', true);
    result.killed = second.signalled;
    if (second.denied.length) throw denied(second.denied);
    running = await waitForExit(env, second.procs, KILL_GRACE);
    after = `${opts.timeout} ms and another ${KILL_GRACE} ms after SIGKILL`;
  }
  if (running.length) {
    const pids = running.map((p) => p.pid);
    throw new EndtreeError(
      'ETIMEDOUT',
      `${plural(pids.length, 'process')} in the tree of ${pid} still running after ${after}: ${pids.join(', ')}`,
      { pids, result },
    );
  }
  return result;
}

export async function descendantsWith(env: Env, pid: number): Promise<number[]> {
  validatePid(pid);
  return collect(await listProcesses(env), [pid]).slice(1);
}

export async function processTreeWith(env: Env, pid: number): Promise<ProcessNode | null> {
  validatePid(pid);
  const table = await listProcesses(env);
  const order = collect(table, [pid]);
  if (!order.length) return null;
  const nodes = new Map<number, ProcessNode>();
  for (const p of order) {
    const proc = table.get(p)!;
    const node: ProcessNode = { pid: p, ppid: proc.ppid, children: [] };
    nodes.set(p, node);
    if (p !== pid) nodes.get(proc.ppid)?.children.push(node);
  }
  return nodes.get(pid)!;
}
