/**
 * Real process trees on Linux. Every process these tests start carries a random marker in its
 * environment; helpers only ever look at (and clean up) processes with that marker.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import endtree, { descendants, EndtreeError, processTree } from '../src/index';

const MARK = `ENDTREE_TEST_MARK=${process.pid}-${Math.random().toString(36).slice(2)}`;
const env = { ...process.env, ENDTREE_TEST_MARK: MARK.split('=')[1] };
const fixture = (name: string) => join(__dirname, 'fixtures', name);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True if `pid` is running (not a zombie) and was started by these tests. */
function ours(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    if (/^\d+ \(.*\) [ZX]/s.test(stat)) return false;
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(MARK);
  } catch {
    return false;
  }
}

/** Waits (briefly) until none of `pids` is running. */
async function gone(pids: number[], ms = 2000): Promise<number[]> {
  const end = Date.now() + ms;
  let alive = pids.filter(ours);
  while (alive.length && Date.now() < end) {
    await sleep(20);
    alive = alive.filter(ours);
  }
  return alive;
}

const started: ChildProcess[] = [];

/** Starts `node tree.cjs depth width ...flags` and resolves with every pid once the tree is up. */
async function spawnTree(depth: number, width: number, ...flags: string[]): Promise<number[]> {
  const child = spawn(process.execPath, [fixture('tree.cjs'), String(depth), String(width), ...flags], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  started.push(child);
  return new Promise((resolve, reject) => {
    let buf = '';
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`tree exited early with ${code}`)));
    child.stdout!.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) resolve(JSON.parse(buf.slice(0, buf.indexOf('\n'))) as number[]);
    });
  });
}

afterAll(() => {
  // Anything a failed test left behind: only processes carrying our marker.
  for (const name of readdirSync('/proc')) {
    if (/^\d+$/.test(name) && ours(Number(name))) {
      try {
        process.kill(Number(name), 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
});

const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

describe.skipIf(process.platform !== 'linux')('Linux, real processes', () => {
  it('kills a whole tree: parent, children and grandchildren', async () => {
    const pids = await spawnTree(2, 2);
    expect(pids).toHaveLength(7);
    expect(pids.every(ours)).toBe(true);

    const result = await endtree(pids[0]!);
    expect(sorted(result.signalled)).toEqual(sorted(pids));
    expect(result.signalled.at(-1)).toBe(pids[0]); // root last, deepest first
    expect(result.killed).toEqual([]);
    expect(pids.filter(ours)).toEqual([]); // already gone when the promise resolves
  });

  it('kills detached descendants (their own process group / session)', async () => {
    const pids = await spawnTree(2, 2, '--detached');
    const result = await endtree(pids[0]!);
    expect(sorted(result.signalled)).toEqual(sorted(pids));
    expect(pids.filter(ours)).toEqual([]);
  });

  it('descendants() and processTree() see the whole tree', async () => {
    const pids = await spawnTree(2, 2, '--detached');
    const root = pids[0]!;
    expect(sorted(await descendants(root))).toEqual(sorted(pids.slice(1)));

    const tree = await processTree(root);
    expect(tree?.pid).toBe(root);
    expect(tree?.children).toHaveLength(2);
    for (const child of tree!.children) {
      expect(child.ppid).toBe(root);
      expect(child.children).toHaveLength(2);
    }
    await endtree(root);
    expect(await descendants(root)).toEqual([]);
    expect(await processTree(root)).toBeNull();
  });

  it('includeRoot: false kills the descendants and leaves the root running', async () => {
    const pids = await spawnTree(2, 1);
    const [root, ...rest] = pids as [number, ...number[]];
    const result = await endtree(root, { includeRoot: false });
    expect(sorted(result.signalled)).toEqual(sorted(rest));
    expect(rest.filter(ours)).toEqual([]);
    expect(ours(root)).toBe(true);
    // the root is not left stopped: it still answers to SIGTERM
    await endtree(root);
    expect(ours(root)).toBe(false);
  });

  it('escalates to SIGKILL when children ignore SIGTERM', async () => {
    const pids = await spawnTree(1, 2, '--stubborn');
    const [root, ...leaves] = pids as [number, ...number[]];
    const start = Date.now();
    const result = await endtree(root, { timeout: 300 });
    expect(Date.now() - start).toBeGreaterThanOrEqual(290);
    expect(sorted(result.signalled)).toEqual(sorted(pids));
    expect(sorted(result.killed)).toEqual(sorted(leaves));
    expect(pids.filter(ours)).toEqual([]);
  });

  it('rejects with ETIMEDOUT when escalation is turned off', async () => {
    const pids = await spawnTree(1, 2, '--stubborn');
    const [root, ...leaves] = pids as [number, ...number[]];
    const error = (await endtree(root, { timeout: 200, escalate: false }).catch((e: unknown) => e)) as EndtreeError;
    expect(error).toBeInstanceOf(EndtreeError);
    expect(error.code).toBe('ETIMEDOUT');
    expect(sorted(error.pids)).toEqual(sorted(leaves));
    expect(leaves.every(ours)).toBe(true);
    expect(ours(root)).toBe(false);
    // the orphaned leaves were re-parented, but endtree can still end them one by one
    for (const leaf of leaves) await endtree(leaf, { signal: 'SIGKILL' });
    expect(leaves.filter(ours)).toEqual([]);
  });

  it('SIGKILL straight away', async () => {
    const pids = await spawnTree(1, 3, '--stubborn');
    const result = await endtree(pids[0]!, { signal: 'SIGKILL' });
    expect(sorted(result.signalled)).toEqual(sorted(pids));
    expect(result.killed).toEqual([]);
    expect(pids.filter(ours)).toEqual([]);
  });

  it('wait: false resolves right after signalling', async () => {
    const pids = await spawnTree(1, 2);
    const result = await endtree(pids[0]!, { wait: false });
    expect(sorted(result.signalled)).toEqual(sorted(pids));
    expect(await gone(pids)).toEqual([]);
  });

  it('does not miss children forked while it works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'endtree-'));
    const pidfile = join(dir, 'pids');
    try {
      const spawner = spawn(process.execPath, [fixture('spawner.cjs'), pidfile], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      started.push(spawner);
      await new Promise<void>((resolve) => spawner.stdout!.once('data', () => resolve()));
      const result = await endtree(spawner.pid!);
      expect(result.signalled.length).toBeGreaterThan(1);
      await sleep(50);
      const children = readFileSync(pidfile, 'utf8').trim().split('\n').map(Number);
      expect(children.length).toBeGreaterThanOrEqual(20);
      expect(await gone(children, 500)).toEqual([]);
      expect(ours(spawner.pid!)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves for a pid that has already exited', async () => {
    const child = spawn(process.execPath, ['-e', ''], { env, stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    const pid = child.pid!;
    expect(ours(pid)).toBe(false);
    expect(await endtree(pid)).toEqual({ pid, signal: 'SIGTERM', signalled: [], killed: [], alreadyExited: [pid] });
    expect(await descendants(pid)).toEqual([]);
  });

  it('resolves for a pid that cannot exist (above pid_max)', async () => {
    const pidMax = Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8'));
    const result = await endtree(pidMax + 1);
    expect(result.signalled).toEqual([]);
    expect(result.alreadyExited).toEqual([pidMax + 1]);
  });

  it('works through the default export like tree-kill', async () => {
    const pids = await spawnTree(1, 1);
    await endtree.endtree(pids[0]!, { signal: 'SIGINT' });
    expect(pids.filter(ours)).toEqual([]);
  });
});
