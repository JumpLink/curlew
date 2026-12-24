/** The restart for a daemon wire mismatch, shared by the window banner and the Accounts dialog. */

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import system from 'system';

import { buildProfile } from '@curlew/store';
import { restartDaemon } from './accounts-daemon.ts';
import { relaunchArgv, restartAfterMismatch, type MismatchSide } from './mismatch-restart-model.ts';

/** Start this window again after a moment, then quit; a unique application would hand a new one to this process. */
function relaunchWindow(app: Gio.Application): void {
  const argv = relaunchArgv(
    {
      launcher: GLib.find_program_in_path('curlew'),
      gjs: GLib.find_program_in_path('gjs'),
      bundle: system.programPath,
    },
    buildProfile === 'development',
  );
  if (argv === null) return;
  try {
    Gio.Subprocess.new(['sh', '-c', 'sleep 1; exec "$@"', 'curlew', ...argv], Gio.SubprocessFlags.NONE);
  } catch {
    return;
  }
  app.quit();
}

export function restartForMismatch(app: Gio.Application, side: MismatchSide): Promise<boolean> {
  return restartAfterMismatch(side, { relaunchWindow: () => relaunchWindow(app), restartDaemon });
}
