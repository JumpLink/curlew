/**
 * `curlew daemon` — receive from every enabled delivery-only backend until stopped.
 *
 * Long-lived by design, and not routed through `runAndExit` for one reason: the exit code is
 * this command's own policy (`daemonExitCode`) rather than "printed, then 0". The signals are
 * installed here, in the frontend, because they are the platform's:
 * `process.on('SIGTERM')`/`'SIGINT'` deliver under gjsify through `GLibUnix.signal_add`
 * (measured on GJS 1.88.1, gjsify 0.49.0), and the handler runs on the JS thread while the CLI's
 * main loop pumps the context.
 *
 * What SIGTERM must NOT do is kill the process: a batch in flight was already acknowledged to the
 * network, so it has to be written first. The signal therefore only aborts — every session is
 * closed, every loop awaited, the conversations rebuilt once, the index closed, and then exit 0.
 */

import { _, fmt } from '@curlew/protocol';
import { LIVE_DATA_NOW } from '@curlew/store';
import type { CommandModule } from 'yargs';

import { daemonExitCode, REBUILD_DEBOUNCE_MS, runDeliveryDaemon } from '../../core/actions/daemon.ts';
import { pickArgv, printJson } from './output.ts';

export const daemonCommand: CommandModule = {
  command: 'daemon',
  get describe() {
    return _(
      'Receive from every enabled delivery-only backend (Signal, WhatsApp) and every enabled XMPP, Matrix and Fediverse account until stopped — the systemd unit in contrib/ runs this',
    );
  },
  builder: (yargs) =>
    yargs
      .option('account', {
        type: 'string',
        describe: _('Restrict to one account id; omit for all'),
      })
      .option('rebuild-debounce', {
        type: 'number',
        describe: fmt(_('Milliseconds of quiet before the conversations are rebuilt (default {ms})'), {
          ms: REBUILD_DEBOUNCE_MS,
        }),
      }),
  handler: (argv) => {
    if (LIVE_DATA_NOW) {
      // It would take the bus name and the connections of the everyday daemon it is meant to use.
      console.error('curlew-daemon: a development build on live data uses the everyday daemon; not started');
      process.exitCode = 1;
      return;
    }
    const raw = argv as Record<string, unknown>;
    const controller = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        if (controller.signal.aborted) return;
        // A second signal (or a third) does not change the plan: the run is already stopping.
        console.error(
          fmt(_('curlew-daemon: {signal} — stopping after the last batch is written'), { signal }),
        );
        controller.abort();
      });
    }
    runDeliveryDaemon({
      accountId: pickArgv<string>(raw, 'account'),
      rebuildDebounceMs: pickArgv<number>(raw, 'rebuild-debounce'),
      signal: controller.signal,
    })
      .then((result) => {
        printJson(result);
        // 2, not 0, when the run ended with nothing left receiving because the network logged the
        // device out — the unit's `RestartPreventExitStatus=2` then leaves it visibly failed.
        process.exit(daemonExitCode(result));
      })
      .catch((err: unknown) => {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
      });
  },
};
