import 'dotenv/config';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

import { buildProfile } from '@curlew/store';

import { pickHandover } from './dispatch.ts';
import { initI18n } from './core/lib/i18n.ts';
import { VERSION } from './core/version.ts';
import './core/lib/keyring.gjs.ts';

import {
  accountsCommand,
  addonCanaryCommand,
  wasmCanaryCommand,
  keyringCanaryCommand,
  backendsCommand,
  calendarCommand,
  checkCommand,
  contactsCommand,
  conversationsCommand,
  daemonCommand,
  demoCommand,
  deliveriesCommand,
  foldersCommand,
  indexCommand,
  mcpCommand,
  messageCommand,
  omemoCommand,
  partsCommand,
  saveCommand,
  searchCommand,
  sendCommand,
  setupCommand,
  syncCommand,
  transcribeCommand,
  watchCommand,
  windowCommand,
} from './frontends/cli/index.ts';

// Before anything produces a string. Every `describe` below is evaluated while `parseArgs()`
// assembles the parser, and a message already formatted keeps the language it was built in — so
// this cannot move below that call, nor into a lazily imported module.
// Not for `curlew mcp`: an agent parses what the tools return, and a German step title or error
// would change what a model sees from one desktop to the next (docs/i18n-status.md).
if (hideBin(process.argv)[0] !== 'mcp') initI18n();

// The window runs a GtkApplication, which cannot nest inside the GLib.MainLoop the command
// handlers below run in (its `activate` never fires). So a plain `curlew window` hands over before
// the parser and the loop exist; `windowCommand` stays registered for `--help` and for Node on
// Linux. `curlew demo` is `CURLEW_DEMO=1 curlew window`, for the same reason. On macOS and Windows
// (Node) the launcher passes no argument, so that opens the window too (dispatch.ts).
const handover = pickHandover(hideBin(process.argv), {
  gjs: typeof (globalThis as { imports?: unknown }).imports !== 'undefined',
  platform: process.platform,
  profile: buildProfile,
});
if (handover) {
  if (handover.demo) process.env.CURLEW_DEMO = '1';
  await import(new URL(handover.bundle, import.meta.url).href);
}

function reportError(err: unknown): void {
  // With yargs' `.fail(false)` (below) yargs no longer prints its own usage dump on a
  // validation/demandCommand failure — so we surface every error's message here, exactly once.
  // For a YError that message is the demandCommand/validation hint (e.g. "Use a command: …").
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}

const parseArgs = () =>
  yargs(hideBin(process.argv))
    .command(searchCommand)
    .command(messageCommand)
    .command(partsCommand)
    .command(saveCommand)
    .command(foldersCommand)
    .command(syncCommand)
    .command(transcribeCommand)
    .command(sendCommand)
    .command(omemoCommand)
    .command(daemonCommand)
    .command(watchCommand)
    .command(indexCommand)
    .command(conversationsCommand)
    .command(deliveriesCommand)
    .command(accountsCommand)
    .command(backendsCommand)
    .command(contactsCommand)
    .command(calendarCommand)
    .command(mcpCommand)
    .command(checkCommand)
    .command(setupCommand)
    .command(addonCanaryCommand)
    .command(wasmCanaryCommand)
    .command(keyringCanaryCommand)
    .command(windowCommand)
    .command(demoCommand)
    .demandCommand(1, 'Please provide a command — `curlew --help` lists them all.')
    // Reject unknown commands instead of silently resolving — on GJS an unmatched command
    // would otherwise leave the main loop running forever (hang); on Node it would exit 0.
    // With this, both reject → reportError → exit 1.
    .strictCommands()
    .scriptName('curlew')
    .version(VERSION)
    // Pin the locale: yargs otherwise translates its own chrome ("Commands:", "Options:") from
    // $LANG while every describe string here stays English, so a German shell got a half-German
    // help screen. It also keeps --help byte-stable across machines and CI.
    .locale('en')
    .help()
    // Don't let yargs print its own multi-line usage dump on a validation/demandCommand failure
    // — it otherwise doubled with the hint we print in reportError (once from yargs, once from
    // us). `.fail(false)` makes yargs THROW instead of printing; reportError then prints the
    // single-line hint. The full command table is still available via `--help`.
    .fail(false)
    .exitProcess(false)
    .parseAsync();

// yargs (with exitProcess(false) + fail(false)) can throw *synchronously* for some nested
// demandCommand failures instead of rejecting. On GJS that surfaces as an uncaught "Module threw
// an exception"; on Node it's an uncaught throw. Normalize it to a rejection so the handlers below
// report it exactly once (reportError prints the hint — yargs no longer prints its own).
let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs();
} catch (err) {
  parsed = Promise.reject(err);
}

// Runtime detection (the same probe the gjsify examples use — no extra dependency). Inlined
// rather than imported from core/runtime.ts because this must not pull a module graph in before
// the loop is established.
const runningOnGjs = typeof (globalThis as { imports?: unknown }).imports !== 'undefined';

if (runningOnGjs) {
  // GJS has no always-on event loop, so a GLib main loop keeps async command handlers (and the
  // long-lived MCP stdio server) alive and pumps their I/O.
  //
  // Most commands kick off async work and call process.exit() themselves when it finishes
  // (directly or via runAndExit), relying on Node keeping its event loop alive in the meantime.
  // So the loop just runs until that happens — we must NOT quit it merely because parseAsync
  // settled: a synchronous, fire-and-forget handler settles it long before its work (and its
  // process.exit) completes. We only step in where nothing else will exit:
  //   - parse/validation errors (rejection) → report + exit;
  //   - yargs' built-in --help / --version → they resolve with no command running.
  //
  // We drive parse fire-and-forget and hand the loop to GJS, which owns teardown. Always exit via process.exit()
  // (gjsify idle-schedules GLib.MainLoop.quit() + system.exit()); a bare imports.system.exit()
  // from an async continuation sets GJS's exit flag without quitting the loop and would hang.
  const GLib = (
    globalThis as unknown as {
      imports: {
        gi: { GLib: { MainLoop: new (ctx: unknown, running: boolean) => { runAsync(): Promise<void> } } };
      };
    }
  ).imports.gi.GLib;
  const loop = new GLib.MainLoop(null, false);
  parsed.then(
    (argv) => {
      const a = argv as Record<string, unknown> | undefined;
      // Only --help / --version resolve here with nothing left to run.
      if (a?.help || a?.version) process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
      // Otherwise a command's async work is in flight and will call process.exit().
    },
    (err) => {
      reportError(err);
      process.exit(typeof process.exitCode === 'number' ? process.exitCode : 1);
    },
  );
  // runAsync, not run: a `&optional` GI import (the keyring driver's `gi://Secret`, ADR 0087) puts a
  // top-level await in the bundle, so this module body runs inside a promise job, and a loop
  // nested there never drains the microtasks the command handler waits on (measured: addon-canary
  // hung, wasm-canary exited silently). runAsync hands the loop to GJS, which runs it once the
  // module has finished evaluating; with no await that is the same moment run() would have.
  void loop.runAsync();
} else {
  parsed.catch(reportError);
}
