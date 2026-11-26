import { describe, expect, it } from 'vitest';
import endtree, { descendants, endtree as named, EndtreeError, processTree } from '../src/index';

const invalidPids: unknown[] = [0, -1, 1.5, NaN, Infinity, 2 ** 53, '123', '1; rm -rf /', '1 & calc', null, undefined, {}, [1], 10n];

describe('validation', () => {
  it.each(invalidPids)('rejects pid %s with EINVAL, without listing or signalling anything', async (pid) => {
    for (const fn of [endtree, descendants, processTree] as Array<(pid: never) => Promise<unknown>>) {
      const error = await fn(pid as never).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(EndtreeError);
      expect(error).toMatchObject({ code: 'EINVAL', name: 'EndtreeError' });
      expect((error as Error).message).toMatch(/pid must be a positive integer/);
    }
  });

  it('rejects instead of throwing synchronously', () => {
    const promise = endtree(-5);
    expect(promise).toBeInstanceOf(Promise);
    return expect(promise).rejects.toThrow(EndtreeError);
  });

  it.each([
    [{ signal: 'SIGFOO' }, /unknown signal "SIGFOO"/],
    [{ signal: 0 }, /unknown signal 0/],
    [{ signal: 12345 }, /unknown signal 12345/],
    [{ signal: 'sigterm' }, /unknown signal/],
    [{ timeout: -1 }, /timeout must be/],
    [{ timeout: NaN }, /timeout must be/],
    [{ timeout: '100' }, /timeout must be/],
  ])('rejects bad options %o', async (options, message) => {
    await expect(endtree(process.pid, options as never)).rejects.toMatchObject({ code: 'EINVAL', message: expect.stringMatching(message) });
  });

  it('rejects non-object options', async () => {
    await expect(endtree(process.pid, null as never)).rejects.toMatchObject({ code: 'EINVAL' });
  });
});

describe('exports', () => {
  it('default export is callable and carries the named exports', () => {
    expect(typeof endtree).toBe('function');
    expect(endtree.endtree).toBe(named);
    expect(endtree.descendants).toBe(descendants);
    expect(endtree.processTree).toBe(processTree);
    expect(endtree.EndtreeError).toBe(EndtreeError);
  });

  it('EndtreeError is a real Error', () => {
    const e = new EndtreeError('EPERM', 'nope', { pids: [1] });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('EndtreeError');
    expect(e.pids).toEqual([1]);
    expect(e.result).toBeUndefined();
  });
});
