/**
 * `curlew sync` and `curlew index` — building and inspecting the local index.
 *
 * Kept apart from `search` on purpose: only `sync` ever writes to the index, so a search can
 * never surprise anyone with disk growth. One mental model, stated in one place.
 */

import { _, _n, fmt } from '@curlew/protocol';
import type { CommandModule } from 'yargs';

import type { SyncProgress } from '@curlew/store';
import type { IndexSyncResult } from '../../core/actions/index.ts';
import { indexSearchForAgent, indexStatus, indexSync } from '../../core/actions/index.ts';
import { MAIL_LIMIT, capLimit } from '../../core/actions/index.ts';
import { rebuildIndex } from '../../core/actions/rebuild-child.ts';
import { pickArgv, runAndExit } from './output.ts';

/**
 * One rewriting line on stderr: what is happening, how far, and what it has found so far.
 *
 * Counts and mailbox names only. The index holds other people's words and a progress line is a
 * log line that gets copied around (ADR 0002 §6), so nothing read out of a message goes here.
 */
function reportProgress(event: SyncProgress): void {
  let line: string;
  if (event.type === 'folder-done') {
    line = fmt(_('  mail {done}/{folders} {folderName} · {added} new'), {
      done: event.done,
      folders: event.folders,
      folderName: event.folderName,
      added: event.added,
    });
  } else if (event.type === 'account-start') {
    line = fmt(_('  mail: {accounts}, this one has {mailboxes}'), {
      accounts: fmt(_n('{n} account', '{n} accounts', event.accounts), { n: event.accounts }),
      mailboxes: fmt(_n('{n} mailbox', '{n} mailboxes', event.folders), { n: event.folders }),
    });
  } else {
    line = fmt(_('  mail done: {mailboxes}, {added} new, {errors}'), {
      mailboxes: fmt(_n('{n} mailbox', '{n} mailboxes', event.folders), { n: event.folders }),
      added: event.added,
      errors: fmt(_n('{n} error', '{n} errors', event.errors), { n: event.errors }),
    });
  }
  // \r plus an erase: overwrite in place, and never leave the longer line's tail behind.
  process.stderr.write(`\r\u001b[2K${line}`);
  if (event.type !== 'folder-done') process.stderr.write('\n');
}

/**
 * One line per account a network told us to wait for — `telegram: rate limited, retry in 42s`.
 *
 * On stderr, so the JSON document on stdout stays parseable by a script. A backend name and a
 * wait only, never the network's own text: that can quote a chat.
 */
function reportRateLimits(result: IndexSyncResult): void {
  for (const chat of result.chats) {
    for (const account of chat.accounts) {
      if (!account.rateLimited) continue;
      const seconds = Math.ceil(account.rateLimited.retryAfterMs / 1000);
      process.stderr.write(
        `${fmt(_('  {backend}: rate limited, retry in {seconds}s'), { backend: chat.backend, seconds })}\n`,
      );
    }
  }
}

/** One line per chat account left to the running daemon — it is receiving, so nothing is wrong. */
function reportHeld(result: IndexSyncResult): void {
  // The whole run stood down: another process holds the index-writer lease — the daemon's
  // 15-minute tick, or a `curlew sync` that is still going. Every count is zero for that reason
  // and not because there was nothing to fetch, so say so before the JSON document.
  if (result.heldBy !== undefined) {
    process.stderr.write(
      `${
        result.heldBy
          ? fmt(_('  the index is being written by {holder} — nothing synced'), { holder: result.heldBy })
          : _('  the index is busy — nothing synced')
      }\n`,
    );
  }
  for (const chat of result.chats) {
    for (const account of chat.accounts) {
      if (!account.heldBy && !account.indexBusy) continue;
      const line = account.heldBy
        ? _('  {backend}: followed by the running daemon, left to it')
        : _('  {backend}: index busy, skipped');
      process.stderr.write(`${fmt(line, { backend: chat.backend })}\n`);
    }
  }
}

export const syncCommand: CommandModule = {
  command: 'sync',
  get describe() {
    return _('Build or update the local full-text index (the only command that writes to it)');
  },
  builder: (yargs) =>
    yargs
      .option('account', {
        type: 'string',
        describe: _('Restrict to one account id (GOA, or e.g. telegram-…); omit for all'),
      })
      .option('folder', {
        type: 'string',
        describe: _('Restrict to one mailbox (skips chat backends); omit for all'),
      })
      .option('full-scan', {
        type: 'boolean',
        describe: _(
          'Mail: force the flag/expunge pass. Chats: re-fetch the newest window, picking up edits and removing what was deleted',
        ),
      }),
  handler: (argv) => {
    const raw = argv as Record<string, unknown>;
    runAndExit(async () => {
      const result = await indexSync({
        accountId: pickArgv<string>(raw, 'account'),
        folder: pickArgv<string>(raw, 'folder'),
        fullScan: pickArgv<boolean>(raw, 'full-scan', 'fullScan'),
        // On stderr, so the result on stdout stays a JSON document a script can read. A sync of
        // several accounts and dozens of mailboxes takes minutes; showing nothing for minutes is
        // indistinguishable from a hang. One rewriting line, so the output does not scroll away.
        onProgress: reportProgress,
      });
      reportRateLimits(result);
      reportHeld(result);
      return result;
    });
  },
};

export const indexCommand: CommandModule = {
  command: 'index',
  get describe() {
    return _('Inspect or query the local index without touching the network');
  },
  handler: () => {},
  builder: (yargs) =>
    yargs
      .demandCommand(1, _('Choose a subcommand: status, search'))
      .command({
        command: 'status',
        describe: _('What the index holds, and which folders are stale'),
        handler: () => {
          runAndExit(() => Promise.resolve(indexStatus()));
        },
      })
      // Not for people: the daemon and the window run it (`rebuildInChild`), so it has no help text.
      .command({
        command: 'rebuild',
        describe: false,
        builder: (y) => y.option('schema', { type: 'number', demandOption: true }),
        handler: (argv) => {
          runAndExit(() => rebuildIndex(Number(argv.schema)));
        },
      })
      .command({
        command: 'search [query]',
        describe: _('Search the index only — offline, no server contact'),
        builder: (y) =>
          y
            .positional('query', { type: 'string', describe: _('Full text across subject, sender and body') })
            .option('from', { type: 'string', describe: _('Sender contains') })
            .option('subject', { type: 'string', describe: _('Subject contains') })
            .option('since', { type: 'string', describe: _('Date header on/after YYYY-MM-DD') })
            .option('before', { type: 'string', describe: _('Date header before YYYY-MM-DD') })
            .option('unseen', { type: 'boolean', describe: _('Only unseen messages') })
            .option('flagged', { type: 'boolean', describe: _('Only flagged messages') })
            .option('attachments', { type: 'boolean', describe: _('Only messages with an attachment') })
            .option('account', { type: 'string', describe: _('Restrict to a GOA account id') })
            .option('folder', { type: 'string', describe: _('Restrict to one mailbox (wire path)') })
            .option('limit', {
              type: 'number',
              describe: fmt(_('Max messages (max {max})'), { max: MAIL_LIMIT.max }),
            }),
        handler: (argv) => {
          const raw = argv as Record<string, unknown>;
          runAndExit(() =>
            indexSearchForAgent(
              {
                query: pickArgv<string>(raw, 'query'),
                from: pickArgv<string>(raw, 'from'),
                subject: pickArgv<string>(raw, 'subject'),
                since: pickArgv<string>(raw, 'since'),
                before: pickArgv<string>(raw, 'before'),
                unseen: pickArgv<boolean>(raw, 'unseen'),
                flagged: pickArgv<boolean>(raw, 'flagged'),
                hasAttachment: pickArgv<boolean>(raw, 'attachments'),
                accountId: pickArgv<string>(raw, 'account'),
                folderPath: pickArgv<string>(raw, 'folder'),
                limit: capLimit(pickArgv<number>(raw, 'limit'), MAIL_LIMIT),
              },
              { frontend: 'cli' },
            ),
          );
        },
      }),
};
