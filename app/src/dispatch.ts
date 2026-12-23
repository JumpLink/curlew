/**
 * Which window bundle, if any, `index.ts` hands over to for the arguments it got. Pure, so a test
 * pins it on Node and GJS without GTK: the window pulls in GTK, which the CLI bundle never loads.
 *
 * GJS (Linux): only an explicit `window` or `demo` opens the window; a bare `curlew` stays the CLI.
 * Node on macOS and Windows: the package's launcher passes no argument, so no argument opens the
 * window as well, from the `--app node` bundle (`gjsify.ship.bundle`, ADR 0024 § A23 in gjsify).
 * Node on Linux has no window bundle at all.
 *
 * A development build opens its own window: `scripts/build-bundle.mjs` names both of its bundles
 * `…-dev`. The default window beside them runs on the installed app's id, data and settings.
 */

import type { BuildProfile } from '@curlew/store';

export interface Handover {
  /** The bundle beside the running one. */
  bundle: `./window${'' | '-dev'}.${'gjs' | 'node'}.mjs`;
  /** `CURLEW_DEMO=1` before the window starts. */
  demo: boolean;
}

export interface RuntimeInfo {
  gjs: boolean;
  /** Node's naming: `linux`, `darwin`, `win32`. */
  platform: string;
  /** The profile of the running bundle. */
  profile: BuildProfile;
}

/** The schemes the desktop entry registers Curlew for (`x-scheme-handler/…`). */
const LINK = /^(sms|smsto):/i;

/**
 * The link of `curlew window <link>`: the desktop entry's `Exec=curlew window %u`, started from a
 * link to a scheme Curlew handles. Null for every other invocation.
 */
export function windowLink(args: readonly string[]): string | null {
  return args.length === 2 && args[0] === 'window' && LINK.test(args[1]!) ? args[1]! : null;
}

/** `args` without the interpreter and the script, as yargs' `hideBin` returns them. */
export function pickHandover(args: readonly string[], runtime: RuntimeInfo): Handover | null {
  const bare = args.length === 0;
  const window = (args.length === 1 && args[0] === 'window') || windowLink(args) !== null;
  const demo = args.length === 1 && args[0] === 'demo';
  if (!window && !demo && !bare) return null;
  const suffix = runtime.profile === 'development' ? '-dev' : '';
  if (runtime.gjs) return bare ? null : { bundle: `./window${suffix}.gjs.mjs`, demo };
  if (runtime.platform === 'darwin' || runtime.platform === 'win32')
    return { bundle: `./window${suffix}.node.mjs`, demo };
  return null;
}

/** Does this runtime ship a window of its own, so `curlew window` need not refuse? */
export function hasWindowBundle(runtime: Omit<RuntimeInfo, 'profile'>): boolean {
  return runtime.gjs || runtime.platform === 'darwin' || runtime.platform === 'win32';
}
