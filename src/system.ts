/**
 * Everything that touches the operating system goes through an `Env`, so the logic can be
 * tested with a fake one (that is how the Windows paths are tested on Linux).
 */
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EndtreeError } from './errors';
import { parsePowerShell, parseProcStat, parsePs, parseWmic, POWERSHELL_SCRIPT, type Proc } from './parse';
import type { Signal } from './types';

export interface ExecResult {
  /** Exit code (non-zero exit codes resolve, they do not throw). */
  code: number;
  stdout: string;
  /** Pid of the helper process, so it can be left out of the process table. */
  pid: number | undefined;
}

export interface Env {
  readonly platform: string;
  /** Our own pid: never stopped, and signalled last if it is part of the tree. */
  readonly pid: number;
  /** Runs a program with an argument array. Never a shell. Rejects if it cannot be started. */
  exec(file: string, args: string[]): Promise<ExecResult>;
  /** `process.kill`: throws an error with `code` `ESRCH` / `EPERM`. */
  kill(pid: number, signal: Signal): void;
  readFile(path: string): string;
  readDir(path: string): string[];
  /** Runs `fn` if the process exits while a tree is frozen. Returns a function that removes it. */
  onExit(fn: () => void): () => void;
}

export const nodeEnv: Env = {
  get platform() {
    return process.platform;
  },
  get pid() {
    return process.pid;
  },
  exec(file, args) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        file,
        args,
        {
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
          timeout: 60_000,
          env: { ...process.env, LC_ALL: 'C' },
        },
        (error, stdout) => {
          if (!error) return resolve({ code: 0, stdout, pid: child.pid });
          const code = (error as { code?: unknown }).code;
          if (typeof code === 'number') return resolve({ code, stdout, pid: child.pid });
          if (code === undefined || code === null) return resolve({ code: -1, stdout, pid: child.pid });
          reject(error);
        },
      );
    });
  },
  kill(pid, signal) {
    process.kill(pid, signal);
  },
  readFile: (path) => readFileSync(path, 'latin1'),
  readDir: (path) => readdirSync(path),
  onExit(fn) {
    process.on('exit', fn);
    return () => {
      process.off('exit', fn);
    };
  },
};

export type Table = Map<number, Proc>;

/** What worked last time, so every listing in one run uses the same source (ids stay comparable). */
interface Cache {
  procfs?: boolean;
  lister?: number;
}
const caches = new WeakMap<Env, Cache>();
const cacheOf = (env: Env): Cache => {
  let c = caches.get(env);
  if (!c) caches.set(env, (c = {}));
  return c;
};

export const errorCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

const usesProcfs = (env: Env) => env.platform === 'linux' || env.platform === 'android';

const tagProc = (p: Proc): Proc => {
  if (p.id !== undefined) p.id = `proc|${p.id}`;
  return p;
};

function readProcfs(env: Env): Table {
  const table: Table = new Map();
  for (const name of env.readDir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const proc = parseProcStat(env.readFile(`/proc/${name}/stat`));
      if (proc) table.set(proc.pid, tagProc(proc));
    } catch {
      // exited while we were reading
    }
  }
  if (!table.size) throw new Error('/proc has no processes');
  return table;
}

interface Lister {
  /** Tags ids so ids from different sources are never compared. */
  kind: string;
  file: string;
  args: string[];
  parse: (stdout: string) => Proc[];
}

const PS_LISTERS: Lister[] = [
  { kind: 'ps', file: 'ps', args: ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'stat=', '-o', 'lstart='], parse: parsePs },
  { kind: 'ps', file: 'ps', args: ['-A', '-o', 'pid=', '-o', 'ppid='], parse: parsePs },
];

function windowsListers(): Lister[] {
  const system32 = join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32');
  const ps = ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT];
  const wmic = ['process', 'get', 'CreationDate,ParentProcessId,ProcessId'];
  return [
    { kind: 'cim', file: join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ps, parse: parsePowerShell },
    { kind: 'cim', file: 'powershell.exe', args: ps, parse: parsePowerShell },
    { kind: 'wmic', file: join(system32, 'wbem', 'WMIC.exe'), args: wmic, parse: parseWmic },
    { kind: 'wmic', file: 'wmic.exe', args: wmic, parse: parseWmic },
  ];
}

async function runListers(env: Env, listers: Lister[], cache: Cache): Promise<Table> {
  const order = listers.map((_, i) => i);
  if (cache.lister !== undefined) order.unshift(...order.splice(cache.lister, 1));
  const problems: string[] = [];
  for (const i of order) {
    const lister = listers[i]!;
    try {
      const { code, stdout, pid } = await env.exec(lister.file, lister.args);
      const procs = code === 0 ? lister.parse(stdout) : [];
      if (procs.length) {
        cache.lister = i;
        const table: Table = new Map();
        for (const p of procs) {
          if (p.pid === pid) continue;
          if (p.id !== undefined) p.id = `${lister.kind}|${p.id}`;
          table.set(p.pid, p);
        }
        return table;
      }
      problems.push(`${lister.file} exited with code ${code}`);
    } catch (e) {
      problems.push(`${lister.file}: ${(e as Error).message}`);
    }
  }
  throw new EndtreeError('ELIST', `Could not list processes (${problems.join('; ')})`);
}

/** Snapshot of every process: /proc on Linux, `ps` elsewhere, PowerShell / wmic on Windows. */
export async function listProcesses(env: Env): Promise<Table> {
  const cache = cacheOf(env);
  if (env.platform === 'win32') return runListers(env, windowsListers(), cache);
  if (usesProcfs(env) && cache.procfs !== false) {
    try {
      const table = readProcfs(env);
      cache.procfs = true;
      return table;
    } catch {
      cache.procfs = false;
    }
  }
  return runListers(env, PS_LISTERS, cache);
}

const kindOf = (id: string) => id.slice(0, id.indexOf('|'));

/**
 * Same process: same pid (checked by the caller) and, when both start times are known and
 * come from the same kind of listing, the same start time.
 */
export const sameProcess = (a: Proc, b: Proc): boolean =>
  a.id === undefined || b.id === undefined || kindOf(a.id) !== kindOf(b.id) || a.id === b.id;

/**
 * Pids of `roots` and all their descendants, parents before children (breadth first).
 * Roots that are missing or zombies are skipped. A child that started before its "parent"
 * is not a child: on Windows the parent pid is never updated, so after the real parent
 * exits the pid can be reused by an unrelated process.
 */
export function collect(table: Table, roots: number[]): number[] {
  const children = new Map<number, Proc[]>();
  for (const p of table.values()) {
    if (p.zombie || p.pid === p.ppid) continue;
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  const seen = new Set<number>();
  const order: number[] = [];
  for (const pid of roots) {
    const root = table.get(pid);
    if (!root || root.zombie || seen.has(pid)) continue;
    seen.add(pid);
    order.push(pid);
  }
  for (let i = 0; i < order.length; i++) {
    const parent = table.get(order[i]!)!;
    for (const child of children.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      if (child.born !== undefined && parent.born !== undefined && child.born < parent.born) continue;
      seen.add(child.pid);
      order.push(child.pid);
    }
  }
  return order;
}

/** Signal 0: true if the pid exists (EPERM means it exists but is not ours). */
export function exists(env: Env, pid: number): boolean {
  try {
    env.kill(pid, 0);
    return true;
  } catch (e) {
    return errorCode(e) === 'EPERM';
  }
}

/**
 * Which of `procs` are still running (not exited, not a zombie, pid not reused).
 * With `cheap` on Windows only a signal-0 check is done, because listing processes there
 * takes most of a second.
 */
export async function stillRunning(env: Env, procs: Proc[], cheap = false): Promise<Proc[]> {
  const candidates = procs.filter((p) => exists(env, p.pid));
  if (!candidates.length) return [];
  if (env.platform === 'win32' && cheap) return candidates;
  if (usesProcfs(env) && cacheOf(env).procfs) {
    return candidates.filter((p) => {
      try {
        const parsed = parseProcStat(env.readFile(`/proc/${p.pid}/stat`));
        const now = parsed && tagProc(parsed);
        return !!now && !now.zombie && sameProcess(p, now);
      } catch {
        return false;
      }
    });
  }
  let table: Table;
  try {
    table = await listProcesses(env);
  } catch {
    return candidates;
  }
  return candidates.filter((p) => {
    const now = table.get(p.pid);
    return !!now && !now.zombie && sameProcess(p, now);
  });
}
