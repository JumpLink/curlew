import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemoryDriver, useSecretStoreDriver } from '@gjsify/secret-store';

import { runKeyringCanary } from '../../../src/frontends/cli/keyring-canary.ts';

// The package smoke runs this against the real keyring on macOS and Windows; here the steps run
// against the memory driver, so the probe itself cannot rot unnoticed.
export default async function keyringCanary() {
  await describe('keyring canary', async () => {
    await it('writes, reads back and removes a made-up account', async () => {
      useSecretStoreDriver(createMemoryDriver());
      const root = mkdtempSync(join(tmpdir(), 'curlew-canary-'));
      try {
        for (const step of ['write', 'read', 'remove'] as const) {
          expect((await runKeyringCanary(step, root, 'made-up-password')).ok).toBeTruthy();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
}
