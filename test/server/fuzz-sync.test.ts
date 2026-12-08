import { describe, it, vi } from 'vitest';
import type * as MergeModule from '../../src/shared/merge.ts';
import { runFuzzMinimised } from '../helpers/fuzzSync.ts';

// Reports the conflicts of every merge to the running fuzz test; the merge itself is unchanged.
vi.mock('../../src/shared/merge.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof MergeModule>();
  return {
    ...actual,
    mergeMarkdown: (base: string, ours: string, theirs: string) => {
      const result = actual.mergeMarkdown(base, ours, theirs);
      const sink = (globalThis as { __cmuMergeConflicts?: MergeModule.MergeConflict[][] }).__cmuMergeConflicts;
      if (result.conflicts.length) sink?.push(result.conflicts);
      return result;
    },
  };
});

/** `1-200,305` → [1, …, 200, 305] */
function parseSeeds(spec: string): number[] {
  return spec.split(',').flatMap((part) => {
    const [from, to] = part.split('-').map(Number);
    return to === undefined ? [from] : Array.from({ length: to - from + 1 }, (_, index) => from + index);
  });
}

const LONG_SEEDS = process.env.CMU_FUZZ_SEEDS;

describe.skipIf(Boolean(LONG_SEEDS))('synchronisation fuzz test (short)', () => {
  for (const seed of [3, 4, 6]) {
    it(`seed ${seed}`, { timeout: 20_000 }, async () => {
      await runFuzzMinimised({ seed, ops: 20, checkEvery: 10 }, 0);
    });
  }
});

describe.runIf(Boolean(LONG_SEEDS))('synchronisation fuzz test (long, CMU_FUZZ_SEEDS)', () => {
  it('runs every seed', { timeout: 24 * 3600_000 }, async () => {
    const ops = Number(process.env.CMU_FUZZ_OPS ?? 100);
    const failures: string[] = [];
    let passed = 0;
    for (const seed of parseSeeds(LONG_SEEDS!)) {
      try {
        const stats = await runFuzzMinimised({ seed, ops, checkEvery: Number(process.env.CMU_FUZZ_CHECK ?? 15), trace: process.env.CMU_FUZZ_TRACE ? (line) => console.log(line) : undefined });
        passed++;
        console.log(`seed ${seed}: ok (${stats.ops} ops, ${stats.checkpoints} checkpoints, ${stats.conflicts} conflicts, ${stats.restarts} restarts)`);
      } catch (error) {
        failures.push(String(error instanceof Error ? error.message : error));
        console.log(`seed ${seed}: FAILED\n${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    console.log(`fuzz: ${passed} passed, ${failures.length} failed`);
    if (failures.length) throw new Error(`${failures.length} seed(s) failed:\n\n${failures.join('\n\n')}`);
  });
});
