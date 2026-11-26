/**
 * Parsers for the process listings endtree reads. Pure functions, unit-tested with fixtures.
 */

/** One row of a process table. */
export interface Proc {
  pid: number;
  ppid: number;
  /** Exited but not yet reaped by its parent. Counts as gone. */
  zombie: boolean;
  /** Start time as a comparable number when known (Linux clock ticks, Windows FILETIME). */
  born?: bigint;
  /** Opaque start-time identity. Same pid + different id = the pid was reused by another process. */
  id?: string;
}

const toInt = (s: string | undefined): number => (s !== undefined && /^\d+$/.test(s) ? Number(s) : NaN);

/**
 * Parses Linux `/proc/<pid>/stat`: `pid (comm) state ppid ... starttime ...`.
 * `comm` can contain spaces and parentheses, so everything is located from the last `)`.
 */
export function parseProcStat(text: string): Proc | undefined {
  const open = text.indexOf(' (');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return undefined;
  const pid = toInt(text.slice(0, open).trim());
  const rest = text.slice(close + 2).trim().split(/\s+/);
  const state = rest[0];
  const ppid = toInt(rest[1]);
  const start = rest[19]; // field 22 (starttime); rest[0] is field 3
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !state) return undefined;
  const proc: Proc = { pid, ppid, zombie: state === 'Z' || state === 'X' || state === 'x' };
  if (start && /^\d+$/.test(start)) {
    proc.born = BigInt(start);
    proc.id = start;
  }
  return proc;
}

/**
 * Parses `ps -A -o pid= -o ppid= -o stat= -o lstart=` (stat and lstart optional):
 * `  345     1 Ss   Tue Nov 24 09:01:12 2026`.
 */
export function parsePs(stdout: string): Proc[] {
  const out: Proc[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\S+)(?:\s+(\S.*?))?)?\s*$/.exec(line);
    if (!m) continue;
    const proc: Proc = { pid: Number(m[1]), ppid: Number(m[2]), zombie: (m[3] ?? '').startsWith('Z') };
    if (m[4]) proc.id = m[4];
    out.push(proc);
  }
  return out;
}

/**
 * Parses the output of {@link POWERSHELL_SCRIPT}: `pid ppid creationFileTime` per line
 * (creation time is 0 when Windows does not report one).
 */
export function parsePowerShell(stdout: string): Proc[] {
  const out: Proc[] = [];
  for (const line of stdout.split(/\r\n|\r|\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+))?\s*$/.exec(line);
    if (!m) continue;
    const proc: Proc = { pid: Number(m[1]), ppid: Number(m[2]), zombie: false };
    if (m[3] && m[3] !== '0') {
      proc.born = BigInt(m[3]);
      proc.id = m[3];
    }
    out.push(proc);
  }
  return out;
}

/**
 * Parses `wmic process get CreationDate,ParentProcessId,ProcessId` (plain table, columns in
 * alphabetical order): `20261124093015.500000+060  4  104`. CreationDate can be blank.
 */
export function parseWmic(stdout: string): Proc[] {
  const out: Proc[] = [];
  for (const line of stdout.split(/\r\n|\r|\n/)) {
    const m = /^\s*(?:(\d{14})\.(\d{6})[+-]\d+\s+)?(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const proc: Proc = { pid: Number(m[4]), ppid: Number(m[3]), zombie: false };
    if (m[1] && m[2]) {
      proc.born = BigInt(m[1] + m[2]);
      proc.id = m[1] + m[2];
    }
    out.push(proc);
  }
  return out;
}

/**
 * PowerShell one-liner that prints `pid ppid creationFileTime` for every process.
 * Passed as a single argv entry (never through a shell) and contains no user input.
 */
export const POWERSHELL_SCRIPT =
  "Get-CimInstance -ClassName Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) }";
