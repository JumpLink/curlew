import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it } from '@gjsify/unit';

const ENTRY = 'app/tests/test.mts';

/** Found from the working directory: the suite is bundled, so `import.meta.url` names the bundle. */
function repoRoot(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ENTRY))) return dir;
    if (dir === dirname(dir)) throw new Error(`${ENTRY} not found above ${process.cwd()}`);
  }
}

function testFiles(dir: string, below = ''): string[] {
  return readdirSync(join(dir, below), { withFileTypes: true }).flatMap((entry) => {
    const path = below ? `${below}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return testFiles(dir, path);
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

export default async () => {
  await describe('test registry', async () => {
    // The runner takes the suites `test.mts` imports; a file left out passes by never running.
    await it('runs every unit test file', async () => {
      const root = repoRoot();
      const entry = readFileSync(join(root, ENTRY), 'utf8');
      const files = testFiles(join(root, 'app/tests/unit'));
      expect(files.length > 100).toBe(true);
      expect(files.filter((file) => !entry.includes(`'./unit/${file}'`))).toStrictEqual([]);
    });
  });
};
