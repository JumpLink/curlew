import { dirname } from 'node:path';
import process from 'node:process';

/**
 * Let SQLite spill its temporary files into the directory of the database `path`.
 *
 * SQLite's own choice is `/var/tmp`, which is often a smaller partition than the home directory:
 * with that one full, every larger write failed with "database or disk is full" although the index
 * had room. The files hold message text, so a private directory is the better place anyway.
 *
 * Call it BEFORE the first open: SQLite reads the variable once per process. A value the person has
 * set wins. A directory that is gone or read-only is skipped by SQLite, which then takes `/var/tmp`;
 * Windows ignores the variable.
 */
export function keepTempFilesBeside(path: string, env: NodeJS.ProcessEnv = process.env): void {
  if (path !== ':memory:') env.SQLITE_TMPDIR ??= dirname(path);
}
