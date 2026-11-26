/**
 * The kill logic against a fake operating system: exact signal order on POSIX, races that are
 * hard to trigger for real, and the Windows (taskkill / PowerShell / wmic) paths.
 */
import { describe, expect, it } from 'vitest';
import { descendantsWith, endtreeWith, processTreeWith } from '../src/core';
import { EndtreeError } from '../src/errors';
import type { Env, ExecResult } from '../src/system';
import type { Signal } from '../src/types';

interface FakeProc {
  pid: number;
  ppid: number;
  start: number;
  /** Owned by another user: every signal fails with EPERM. */
  foreign?: boolean;
  /** Ignores SIGTERM (and on Windows refuses a non-forced taskkill). */
  stubborn?: boolean;
  /** Windows: a windowed program that closes on a non-forced taskkill. */
  gui?: boolean;
  zombie?: boolean;
}

const sysError = (code: string) => Object.assign(new Error(`kill ${code}`), { code });

class FakeOS implements Env {
  procs = new Map<number, FakeProc>();
  kills: Array<[number, Signal]> = [];
  execs: Array<[string, string[]]> = [];
  exitHooks = new Set<() => void>();
  failing = new Set<string>();
  onStop?: (pid: number) => void;
  onList?: (n: number) => void;
  lists = 0;

  constructor(
    readonly platform: string,
    rows: Array<[pid: number, ppid: number, extra?: Partial<FakeProc>]>,
    readonly pid = 999_999,
  ) {
    for (const [pid, ppid, extra] of rows) this.add(pid, ppid, extra);
  }

  add(pid: number, ppid: number, extra: Partial<FakeProc> = {}) {
    this.procs.set(pid, { pid, ppid, start: 1000 + pid, ...extra });
  }

  /** Signals sent, without the signal-0 existence checks. */
  get sent() {
    return this.kills.filter(([, s]) => s !== 0);
  }

  treeOf(pid: number): number[] {
    const out = [pid];
    for (let i = 0; i < out.length; i++) {
      for (const p of this.procs.values()) if (p.ppid === out[i] && !out.includes(p.pid)) out.push(p.pid);
    }
    return out.filter((p) => this.procs.has(p));
  }

  async exec(file: string, args: string[]): Promise<ExecResult> {
    this.execs.push([file, args]);
    const name = file.toLowerCase();
    const kind = name.includes('taskkill') ? 'taskkill' : name.includes('powershell') ? 'powershell' : name.includes('wmic') ? 'wmic' : 'ps';
    if (this.failing.has(kind)) throw sysError('ENOENT');
    if (kind === 'taskkill') return this.taskkill(args);
    this.onList?.(++this.lists);
    const rows = [...this.procs.values()];
    if (kind === 'powershell') {
      return { code: 0, stdout: rows.map((p) => `${p.pid} ${p.ppid} ${p.start}`).join('\r\n'), pid: 4242 };
    }
    if (kind === 'wmic') {
      const date = (n: number) => `20261124${String(n).padStart(6, '0')}.000000+000`;
      const lines = rows.map((p) => `${date(p.start)}  ${p.ppid}  ${p.pid}`);
      return { code: 0, stdout: ['CreationDate  ParentProcessId  ProcessId', ...lines].join('\r\r\n'), pid: 4243 };
    }
    if (this.failing.has('ps-full') && args.includes('lstart=')) return { code: 1, stdout: '', pid: 4244 };
    const full = args.includes('lstart=');
    const stdout = rows
      .map((p) => `${p.pid} ${p.ppid}` + (full ? ` ${p.zombie ? 'Z' : 'S'} Tue Nov 24 00:00:${p.start} 2026` : ''))
      .join('\n');
    return { code: 0, stdout, pid: 4244 };
  }

  taskkill(args: string[]): ExecResult {
    const force = args.includes('/F');
    const pids = args.flatMap((a, i) => (args[i - 1] === '/PID' ? [Number(a)] : []));
    let code = 0;
    for (const root of pids) {
      if (!this.procs.has(root)) code = 128;
      for (const pid of this.treeOf(root)) {
        const p = this.procs.get(pid)!;
        if (p.foreign || (!force && !p.gui)) code = 1;
        else this.procs.delete(pid);
      }
    }
    return { code, stdout: '', pid: 4245 };
  }

  kill(pid: number, signal: Signal) {
    this.kills.push([pid, signal]);
    const p = this.procs.get(pid);
    if (!p) throw sysError('ESRCH');
    if (p.foreign) throw sysError('EPERM');
    if (signal === 0 || signal === 'SIGCONT') return;
    if (signal === 'SIGSTOP') return this.onStop?.(pid);
    if (signal === 'SIGKILL' || !p.stubborn) this.procs.delete(pid);
  }

  readFile(): string {
    throw sysError('ENOENT');
  }

  readDir(): string[] {
    throw sysError('ENOENT');
  }

  onExit(fn: () => void) {
    this.exitHooks.add(fn);
    return () => {
      this.exitHooks.delete(fn);
    };
  }
}

// 100 ─┬─ 101 ── 103
//      └─ 102
const TREE: Array<[number, number]> = [[1, 0], [100, 1], [101, 100], [102, 100], [103, 101], [500, 1]];

const indexOfCall = (os: FakeOS, pid: number, signal: Signal) =>
  os.sent.findIndex(([p, s]) => p === pid && s === signal);

describe('POSIX (fake)', () => {
  it('stops parents first, signals deepest first, then resumes', async () => {
    const os = new FakeOS('darwin', TREE);
    const result = await endtreeWith(os, 100);
    expect(result).toEqual({ pid: 100, signal: 'SIGTERM', signalled: [103, 102, 101, 100], killed: [], alreadyExited: [] });
    expect(os.sent.slice(0, 8)).toEqual([
      [100, 'SIGSTOP'], [101, 'SIGSTOP'], [102, 'SIGSTOP'], [103, 'SIGSTOP'],
      [103, 'SIGTERM'], [102, 'SIGTERM'], [101, 'SIGTERM'], [100, 'SIGTERM'],
    ]);
    expect(os.sent.slice(8).every(([, s]) => s === 'SIGCONT')).toBe(true);
    expect(os.procs.has(1) && os.procs.has(500)).toBe(true);
    expect(os.sent.some(([p]) => p === 1 || p === 500)).toBe(false);
    expect(os.exitHooks.size).toBe(0);
  });

  it('catches a child forked between the snapshot and the stop', async () => {
    const os = new FakeOS('darwin', TREE);
    os.onStop = (pid) => {
      if (pid === 101 && !os.procs.has(104)) os.add(104, 101);
    };
    const result = await endtreeWith(os, 100);
    expect(result.signalled).toContain(104);
    expect(indexOfCall(os, 104, 'SIGSTOP')).toBeLessThan(indexOfCall(os, 103, 'SIGTERM'));
    expect(os.procs.has(104)).toBe(false);
  });

  it('lets go of a pid that was reused by an unrelated process while it was being stopped', async () => {
    const os = new FakeOS('darwin', TREE);
    os.onStop = (pid) => {
      if (pid === 102) os.add(102, 1, { start: 5 }); // 102 exited and the pid was reused
    };
    const result = await endtreeWith(os, 100);
    expect(result.signalled).toEqual([103, 101, 100]);
    expect(result.alreadyExited).toEqual([102]);
    expect(indexOfCall(os, 102, 'SIGCONT')).toBeGreaterThan(-1);
    expect(indexOfCall(os, 102, 'SIGTERM')).toBe(-1);
    expect(os.procs.has(102)).toBe(true);
  });

  it('never stops its own process and signals it last, after resuming the rest', async () => {
    const os = new FakeOS('darwin', TREE, 101);
    const result = await endtreeWith(os, 100, { wait: false });
    expect(indexOfCall(os, 101, 'SIGSTOP')).toBe(-1);
    expect(result.signalled.at(-1)).toBe(101);
    const lastCont = os.sent.map(([, s]) => s).lastIndexOf('SIGCONT');
    expect(indexOfCall(os, 101, 'SIGTERM')).toBeGreaterThan(lastCont);
  });

  it('does not freeze for job-control signals (SIGCONT would cancel them)', async () => {
    const os = new FakeOS('darwin', TREE);
    await endtreeWith(os, 100, { signal: 'SIGTSTP', wait: false });
    expect(os.sent.map(([, s]) => s)).toEqual(['SIGTSTP', 'SIGTSTP', 'SIGTSTP', 'SIGTSTP']);
  });

  it('includeRoot: false leaves the root running', async () => {
    const os = new FakeOS('darwin', TREE);
    const result = await endtreeWith(os, 100, { includeRoot: false });
    expect(result.signalled).toEqual([103, 102, 101]);
    expect(os.procs.has(100)).toBe(true);
    expect(indexOfCall(os, 100, 'SIGTERM')).toBe(-1);
    expect(indexOfCall(os, 100, 'SIGCONT')).toBeGreaterThan(-1);
  });

  it('skips zombies', async () => {
    const os = new FakeOS('darwin', [...TREE.filter(([p]) => p !== 103), [103, 101]]);
    os.procs.get(103)!.zombie = true;
    expect((await endtreeWith(os, 100)).signalled).toEqual([102, 101, 100]);
  });

  it('escalates to SIGKILL after the timeout', async () => {
    const os = new FakeOS('darwin', TREE);
    os.procs.get(103)!.stubborn = true;
    const result = await endtreeWith(os, 100, { timeout: 50 });
    expect(result.signalled).toEqual([103, 102, 101, 100]);
    expect(result.killed).toEqual([103]);
    expect(os.procs.has(103)).toBe(false);
  });

  it('rejects with ETIMEDOUT when escalation is off', async () => {
    const os = new FakeOS('darwin', TREE);
    os.procs.get(103)!.stubborn = true;
    const error = await endtreeWith(os, 100, { timeout: 30, escalate: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EndtreeError);
    expect(error).toMatchObject({ code: 'ETIMEDOUT', pids: [103] });
    expect((error as EndtreeError).result?.signalled).toEqual([103, 102, 101, 100]);
    expect(os.procs.has(103)).toBe(true);
  });

  it('rejects with EPERM, after signalling everything it may signal', async () => {
    const os = new FakeOS('darwin', TREE);
    os.procs.get(102)!.foreign = true;
    const error = (await endtreeWith(os, 100).catch((e: unknown) => e)) as EndtreeError;
    expect(error.code).toBe('EPERM');
    expect(error.pids).toEqual([102]);
    expect(error.message).toMatch(/Not permitted to signal 1 process in the tree of 100 \(102\)/);
    expect(error.result?.signalled).toEqual([103, 101, 100]);
    expect(os.procs.has(103) || os.procs.has(101) || os.procs.has(100)).toBe(false);
  });

  it('resolves for a pid that is not running, without signalling anything', async () => {
    const os = new FakeOS('darwin', TREE);
    expect(await endtreeWith(os, 4321)).toEqual({ pid: 4321, signal: 'SIGTERM', signalled: [], killed: [], alreadyExited: [4321] });
    expect(os.sent).toEqual([]);
  });

  it('resumes the tree if listing fails halfway', async () => {
    const os = new FakeOS('darwin', TREE);
    os.onList = (n) => {
      if (n === 1) os.failing.add('ps'); // the second listing fails
    };
    await expect(endtreeWith(os, 100)).rejects.toMatchObject({ code: 'ELIST' });
    expect(os.sent.filter(([, s]) => s === 'SIGCONT').map(([p]) => p)).toEqual([100, 101, 102, 103]);
    expect(os.sent.some(([, s]) => s === 'SIGTERM')).toBe(false);
    expect(os.exitHooks.size).toBe(0);
  });

  it('falls back to plain `ps -o pid= -o ppid=`', async () => {
    const os = new FakeOS('darwin', TREE);
    os.failing.add('ps-full');
    expect(await descendantsWith(os, 100)).toEqual([101, 102, 103]);
    expect(os.execs.map(([, a]) => a.join(' '))).toEqual([
      '-A -o pid= -o ppid= -o stat= -o lstart=',
      '-A -o pid= -o ppid=',
    ]);
  });

  it('descendants() and processTree()', async () => {
    const os = new FakeOS('darwin', TREE);
    expect(await descendantsWith(os, 100)).toEqual([101, 102, 103]);
    expect(await descendantsWith(os, 103)).toEqual([]);
    expect(await descendantsWith(os, 4321)).toEqual([]);
    expect(await processTreeWith(os, 100)).toEqual({
      pid: 100,
      ppid: 1,
      children: [
        { pid: 101, ppid: 100, children: [{ pid: 103, ppid: 101, children: [] }] },
        { pid: 102, ppid: 100, children: [] },
      ],
    });
    expect(await processTreeWith(os, 4321)).toBeNull();
    expect(os.sent).toEqual([]);
  });
});

describe('Windows (fake)', () => {
  const taskkills = (os: FakeOS) => os.execs.filter(([f]) => f.toLowerCase().includes('taskkill')).map(([, a]) => a.join(' '));

  it('lists with PowerShell (no shell, fixed script) and kills with taskkill /T /F for SIGKILL', async () => {
    const os = new FakeOS('win32', TREE);
    const result = await endtreeWith(os, 100, { signal: 'SIGKILL' });
    expect(result.signalled).toEqual([103, 102, 101, 100]);
    expect(taskkills(os)).toEqual(['/T /F /PID 100']);
    const [file, args] = os.execs[0]!;
    expect(file).toMatch(/powershell\.exe$/i);
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect([...os.procs.keys()]).toEqual([1, 500]);
  });

  it('asks politely first: no /F when every process closes', async () => {
    const os = new FakeOS('win32', TREE.map(([p, pp]) => [p, pp, { gui: true }] as [number, number, Partial<FakeProc>]));
    const result = await endtreeWith(os, 100);
    expect(taskkills(os)).toEqual(['/T /PID 100']);
    expect(result.signalled).toEqual([103, 102, 101, 100]);
    expect(os.procs.has(100)).toBe(false);
  });

  it('forces right away when a process refuses to close (console programs)', async () => {
    const os = new FakeOS('win32', TREE);
    await endtreeWith(os, 100);
    expect(taskkills(os)).toEqual(['/T /PID 100', '/T /F /PID 100']);
    expect(os.procs.has(103)).toBe(false);
  });

  it('includeRoot: false runs taskkill on the direct children only', async () => {
    const os = new FakeOS('win32', TREE);
    const result = await endtreeWith(os, 100, { includeRoot: false, signal: 'SIGKILL' });
    expect(taskkills(os)).toEqual(['/T /F /PID 101 /PID 102']);
    expect(result.signalled).toEqual([103, 102, 101]);
    expect(os.procs.has(100)).toBe(true);
  });

  it('ignores a stale parent pid (child older than its parent)', async () => {
    const os = new FakeOS('win32', [...TREE, [300, 100, { start: 1 }]]);
    expect(await descendantsWith(os, 100)).toEqual([101, 102, 103]);
  });

  it('falls back to wmic when PowerShell is missing', async () => {
    const os = new FakeOS('win32', TREE);
    os.failing.add('powershell');
    expect(await descendantsWith(os, 100)).toEqual([101, 102, 103]);
    expect(os.execs.map(([f]) => f.toLowerCase().includes('wmic'))).toEqual([false, false, true]);
  });

  it('still runs taskkill /T on the root when processes cannot be listed', async () => {
    const os = new FakeOS('win32', TREE);
    os.failing.add('powershell').add('wmic');
    const result = await endtreeWith(os, 100);
    expect(taskkills(os)).toEqual(['/T /PID 100', '/T /F /PID 100']);
    expect(result.signalled).toEqual([100]);
    expect(os.procs.has(103)).toBe(false);
  });

  it('rejects with ELIST for includeRoot: false when processes cannot be listed', async () => {
    const os = new FakeOS('win32', TREE);
    os.failing.add('powershell').add('wmic');
    await expect(endtreeWith(os, 100, { includeRoot: false })).rejects.toMatchObject({ code: 'ELIST' });
    expect(taskkills(os)).toEqual([]);
  });

  it('terminates leftovers directly when taskkill is unavailable', async () => {
    const os = new FakeOS('win32', TREE);
    os.failing.add('taskkill');
    const result = await endtreeWith(os, 100);
    expect(result.signalled).toEqual([103, 102, 101, 100]);
    expect(os.sent.filter(([, s]) => s === 'SIGKILL').map(([p]) => p)).toEqual([100, 101, 102, 103]);
    expect(os.procs.has(100) || os.procs.has(103)).toBe(false);
  });

  it('rejects with EPERM for processes it may not terminate', async () => {
    const os = new FakeOS('win32', TREE);
    os.procs.get(103)!.foreign = true;
    await expect(endtreeWith(os, 100, { signal: 'SIGKILL' })).rejects.toMatchObject({ code: 'EPERM', pids: [103] });
  });

  it('resolves for a pid that is not running', async () => {
    const os = new FakeOS('win32', TREE);
    expect((await endtreeWith(os, 4321)).alreadyExited).toEqual([4321]);
    expect(taskkills(os)).toEqual([]);
  });

  it('only ever passes validated integers to taskkill', async () => {
    const os = new FakeOS('win32', TREE);
    await expect(endtreeWith(os, '100 & calc' as unknown as number)).rejects.toMatchObject({ code: 'EINVAL' });
    expect(os.execs).toEqual([]);
  });
});
