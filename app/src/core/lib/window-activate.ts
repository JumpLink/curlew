/**
 * How the daemon brings the window up for a notification click: a running window takes an
 * `org.freedesktop.Application.ActivateAction` over the bus; with none running the desktop entry
 * starts one, told by an environment variable what to show.
 *
 * Shared by the message notifications (`open-conversation`) and the access prompt
 * (`show-access-prompt`).
 */

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { APP_ID_NOW } from '@curlew/store';
import { scopedArgv } from './window-launch.ts';

export const APP_ID = APP_ID_NOW;
const APP_PATH = `/${APP_ID_NOW.replaceAll('.', '/')}`;

/**
 * What lets the window take focus: the shell hands the daemon an activation token for the click
 * (`ActivationToken`, notification spec 1.3), and the application only raises itself when it gets
 * one back. Without it a Wayland compositor treats the call as a background app asking for focus
 * and leaves the window where it is.
 */
export function platformData(token: string | undefined): Record<string, GLib.Variant> {
  return token
    ? { 'activation-token': new GLib.Variant('s', token), 'desktop-startup-id': new GLib.Variant('s', token) }
    : {};
}

/** The environment a cold start of the window reads to know what to show. */
export interface WindowEnv {
  name: string;
  value: string;
}

/** Run the app action `action` in the window; with no window running, start one with `env` set. */
export function activateWindowAction(
  connection: Gio.DBusConnection,
  action: string,
  parameter: GLib.Variant | null,
  env: WindowEnv,
  token?: string,
): void {
  connection.call(
    APP_ID,
    APP_PATH,
    'org.freedesktop.Application',
    'ActivateAction',
    new GLib.Variant('(sava{sv})', [action, parameter ? [parameter] : [], platformData(token)]),
    null,
    Gio.DBusCallFlags.NO_AUTO_START,
    5_000,
    null,
    (_source, result) => {
      try {
        connection.call_finish(result!);
      } catch {
        launchWindow(env, token);
      }
    },
  );
}

function launchWindow(env: WindowEnv, token?: string): void {
  try {
    const entry = Gio.AppInfo.get_all().find((app) => app.get_id() === `${APP_ID}.desktop`);
    if (!entry) return;
    if (launchScoped(entry, env, token)) return;
    const context = new Gio.AppLaunchContext();
    context.setenv(env.name, env.value);
    if (token) {
      context.setenv('XDG_ACTIVATION_TOKEN', token);
      context.setenv('DESKTOP_STARTUP_ID', token);
    }
    entry.launch([], context);
  } catch {
    // No desktop entry installed: the notification still did its job.
  }
}

/** Starts the window in a scope of its own when the daemon runs as a systemd unit; see `window-launch.ts`. */
function launchScoped(entry: Gio.AppInfo, env: WindowEnv, token?: string): boolean {
  const systemdRun = GLib.find_program_in_path('systemd-run');
  const commandline = entry.get_commandline();
  if (!GLib.getenv('INVOCATION_ID') || !systemdRun || !commandline) return false;
  try {
    const [, argv] = GLib.shell_parse_argv(commandline);
    const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.NONE });
    launcher.setenv(env.name, env.value, true);
    if (token) {
      launcher.setenv('XDG_ACTIVATION_TOKEN', token, true);
      launcher.setenv('DESKTOP_STARTUP_ID', token, true);
    }
    launcher.unsetenv('INVOCATION_ID');
    launcher.unsetenv('JOURNAL_STREAM');
    launcher.spawnv(scopedArgv(systemdRun, APP_ID, `${GLib.get_monotonic_time()}`, argv ?? []));
    return true;
  } catch {
    return false;
  }
}
