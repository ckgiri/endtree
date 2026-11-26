import { describe, expect, it } from 'vitest';
import { parsePowerShell, parseProcStat, parsePs, parseWmic, POWERSHELL_SCRIPT } from '../src/parse';
import { collect, sameProcess, type Table } from '../src/system';
import type { Proc } from '../src/parse';

describe('parseProcStat (Linux /proc/<pid>/stat)', () => {
  it('reads pid, ppid, state and start time', () => {
    const line =
      '41550 (cat) R 41546 41550 41546 0 -1 4194304 91 0 0 0 0 0 0 0 20 0 1 0 130275 8720384 480 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0';
    expect(parseProcStat(line)).toEqual({ pid: 41550, ppid: 41546, zombie: false, born: 130275n, id: '130275' });
  });

  it('handles spaces and parentheses in the command name', () => {
    const line = '77 (my (weird) name) S 1 77 77 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0 0';
    expect(parseProcStat(line)).toMatchObject({ pid: 77, ppid: 1, zombie: false, id: '999' });
  });

  it('marks zombies and dead processes', () => {
    expect(parseProcStat('5 (x) Z 4 5 5 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0')?.zombie).toBe(true);
    expect(parseProcStat('5 (x) X 4 5 5 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 10 0 0')?.zombie).toBe(true);
  });

  it('rejects garbage', () => {
    expect(parseProcStat('')).toBeUndefined();
    expect(parseProcStat('hello')).toBeUndefined();
    expect(parseProcStat('abc (x) S 1')).toBeUndefined();
  });
});

describe('parsePs', () => {
  it('reads Linux procps output', () => {
    const out = [
      '      1       0 Ss   Tue Nov 24 22:07:38 2026',
      '      2       0 S    Tue Nov 24 22:07:38 2026',
      '   1234       1 Sl   Tue Nov 24 22:10:01 2026',
      '   1240    1234 Z    Tue Nov 24 22:10:02 2026',
      '',
    ].join('\n');
    expect(parsePs(out)).toEqual([
      { pid: 1, ppid: 0, zombie: false, id: 'Tue Nov 24 22:07:38 2026' },
      { pid: 2, ppid: 0, zombie: false, id: 'Tue Nov 24 22:07:38 2026' },
      { pid: 1234, ppid: 1, zombie: false, id: 'Tue Nov 24 22:10:01 2026' },
      { pid: 1240, ppid: 1234, zombie: true, id: 'Tue Nov 24 22:10:02 2026' },
    ]);
  });

  it('reads macOS output (Z+ zombies, single-digit days)', () => {
    const out = [
      '    1     0 Ss     Mon Nov  2 08:00:00 2026',
      '  501     1 S      Mon Nov  2 08:01:00 2026',
      '  777   501 Z+     Mon Nov  2 08:02:00 2026',
    ].join('\n');
    const procs = parsePs(out);
    expect(procs.map((p) => [p.pid, p.ppid, p.zombie])).toEqual([
      [1, 0, false],
      [501, 1, false],
      [777, 501, true],
    ]);
    expect(procs[1]!.id).toBe('Mon Nov  2 08:01:00 2026');
  });

  it('reads the pid/ppid-only fallback', () => {
    expect(parsePs('  10   1\n  11  10\r\n')).toEqual([
      { pid: 10, ppid: 1, zombie: false },
      { pid: 11, ppid: 10, zombie: false },
    ]);
  });

  it('skips headers and junk', () => {
    expect(parsePs('  PID  PPID\nps: warning\n  3  1 S Tue Nov 24 22:07:38 2026')).toHaveLength(1);
  });
});

describe('parsePowerShell (Windows)', () => {
  it('reads pid, ppid and creation FILETIME', () => {
    const out = '0 0 0\r\n4 0 134081544000000000\r\n\r\n104 4 134081544010000000\r\n5120 4404 134081599123456789\r\n';
    expect(parsePowerShell(out)).toEqual([
      { pid: 0, ppid: 0, zombie: false },
      { pid: 4, ppid: 0, zombie: false, born: 134081544000000000n, id: '134081544000000000' },
      { pid: 104, ppid: 4, zombie: false, born: 134081544010000000n, id: '134081544010000000' },
      { pid: 5120, ppid: 4404, zombie: false, born: 134081599123456789n, id: '134081599123456789' },
    ]);
  });

  it('the script contains no double quotes and no user input', () => {
    expect(POWERSHELL_SCRIPT).not.toContain('"');
    expect(POWERSHELL_SCRIPT).toContain('Win32_Process');
  });
});

describe('parseWmic (Windows fallback)', () => {
  it('reads the plain table, including blank creation dates and \\r\\r\\n line ends', () => {
    const out = [
      'CreationDate               ParentProcessId  ProcessId  ',
      '                           0                0          ',
      '20261124093015.500000+060  0                4          ',
      '20261124093016.125000+060  4                104        ',
      '20261124101500.000000-300  4404             5120       ',
      '',
    ].join('\r\r\n');
    expect(parseWmic(out)).toEqual([
      { pid: 0, ppid: 0, zombie: false },
      { pid: 4, ppid: 0, zombie: false, born: 20261124093015500000n, id: '20261124093015500000' },
      { pid: 104, ppid: 4, zombie: false, born: 20261124093016125000n, id: '20261124093016125000' },
      { pid: 5120, ppid: 4404, zombie: false, born: 20261124101500000000n, id: '20261124101500000000' },
    ]);
  });
});

const table = (rows: Array<[pid: number, ppid: number, extra?: Partial<Proc>]>): Table =>
  new Map(rows.map(([pid, ppid, extra]) => [pid, { pid, ppid, zombie: false, ...extra }]));

describe('collect', () => {
  it('walks the tree breadth first, parents before children', () => {
    const t = table([[1, 0], [10, 1], [11, 10], [12, 10], [13, 11], [20, 1], [21, 20]]);
    expect(collect(t, [10])).toEqual([10, 11, 12, 13]);
    expect(collect(t, [1])).toEqual([1, 10, 20, 11, 12, 21, 13]);
  });

  it('returns nothing for a missing or zombie root, and skips zombie children', () => {
    const t = table([[1, 0], [10, 1, { zombie: true }], [20, 1], [21, 20, { zombie: true }]]);
    expect(collect(t, [99])).toEqual([]);
    expect(collect(t, [10])).toEqual([]);
    expect(collect(t, [20])).toEqual([20]);
  });

  it('survives cycles and self-parented processes (Windows pid 0)', () => {
    const t = table([[0, 0], [5, 6], [6, 5]]);
    expect(collect(t, [0])).toEqual([0]);
    expect(collect(t, [5])).toEqual([5, 6]);
  });

  it('ignores a stale parent pid: a "child" that started before its parent', () => {
    // 300's real parent exited and pid 200 was reused by a newer, unrelated process.
    const t = table([
      [200, 1, { born: 500n, id: '500' }],
      [300, 200, { born: 100n, id: '100' }],
      [301, 200, { born: 600n, id: '600' }],
    ]);
    expect(collect(t, [200])).toEqual([200, 301]);
  });

  it('accepts several roots', () => {
    const t = table([[1, 0], [10, 1], [11, 10], [20, 1], [21, 20]]);
    expect(collect(t, [10, 20])).toEqual([10, 20, 11, 21]);
  });
});

describe('sameProcess', () => {
  const p = (id?: string): Proc => ({ pid: 1, ppid: 0, zombie: false, ...(id === undefined ? {} : { id }) });
  it('compares start times from the same kind of listing only', () => {
    expect(sameProcess(p('proc|10'), p('proc|10'))).toBe(true);
    expect(sameProcess(p('proc|10'), p('proc|11'))).toBe(false);
    expect(sameProcess(p('proc|10'), p('ps|Tue Nov 24'))).toBe(true);
    expect(sameProcess(p(), p('proc|11'))).toBe(true);
  });
});
