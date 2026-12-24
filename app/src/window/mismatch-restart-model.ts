/** What the one restart does for each side of a wire mismatch; the actions are injected so it runs on Node. */

export type MismatchSide = 'daemon-older' | 'window-older';

export interface MismatchRestartActions {
  /** Start this window again and quit; the window is the side that is behind. */
  relaunchWindow(): void;
  /** Restart the background service; the service is the side that is behind. */
  restartDaemon(): Promise<void>;
}

/** Resolves with whether the restart went through; false means the mismatch is still there. */
export async function restartAfterMismatch(
  side: MismatchSide,
  actions: MismatchRestartActions,
): Promise<boolean> {
  if (side === 'window-older') {
    actions.relaunchWindow();
    return true;
  }
  try {
    await actions.restartDaemon();
    return true;
  } catch {
    return false;
  }
}

export interface RelaunchPaths {
  /** `curlew` on the PATH: the launcher of the installed, everyday build. */
  launcher: string | null;
  gjs: string | null;
  /** The bundle this process runs. */
  bundle: string | null;
}

/**
 * The command that starts this window again. The bundle is a module, not an executable, so the
 * launcher the desktop file runs comes first (it sets the environment a build needs, e.g.
 * LD_PRELOAD on a phone). A development build never uses it: that would open the everyday curlew.
 */
export function relaunchArgv(paths: RelaunchPaths, development: boolean): string[] | null {
  if (paths.launcher && !development) return [paths.launcher, 'window'];
  return paths.gjs && paths.bundle ? [paths.gjs, '-m', paths.bundle, 'window'] : null;
}
