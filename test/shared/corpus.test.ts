import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { corpusFiles } from '../helpers/corpus.ts';
import { roundTripProblems } from '../helpers/roundtrip.ts';

const files = corpusFiles();

describe.skipIf(files.length === 0)('external corpus (CMU_CORPUS_DIRS)', () => {
  it(`round-trips all ${files.length} documents`, () => {
    const failures: string[] = [];
    for (const file of files) {
      const problems = roundTripProblems(readFileSync(file, 'utf8'));
      if (problems.length) failures.push(`${file}\n${problems.join('\n')}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});
