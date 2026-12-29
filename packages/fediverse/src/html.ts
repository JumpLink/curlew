/**
 * A status body as plain text.
 *
 * Servers send sanitised HTML: paragraphs, line breaks, links, and from GoToSocial and newer
 * Mastodon also lists, quotes and code. Nothing here renders or trusts it: tags become line breaks or
 * vanish, everything else is text.
 *
 * A mention keeps what it shows and is reported as a range. Any other link becomes its address, because
 * Mastodon shortens the visible text and hides the rest in spans.
 */

import { type Mention, normalizeMentions } from '@curlew/protocol';

export interface PlainText {
  text: string;
  mentions: Mention[] | undefined;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : '\ufffd';
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const BLOCKS = new Set(['p', 'div', 'blockquote', 'pre', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;

function attribute(attributes: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attributes);
  return match ? decodeEntities(match[1] ?? match[2] ?? '') : null;
}

/** `who` answers which handle a mention link names, or null when it is an ordinary link. */
export function htmlToText(html: string, who: (href: string) => string | null, self: string): PlainText {
  let out = '';
  /** Line breaks owed before the next text: they are only written once something follows. */
  let owed = 0;
  let link: { start: number; href: string; handle: string | null } | null = null;
  let pre = 0;
  const mentions: Mention[] = [];

  const breakLine = (): void => {
    if (out && owed) out += '\n'.repeat(owed);
    owed = 0;
  };
  const write = (text: string): void => {
    if (!text) return;
    breakLine();
    out += text;
  };
  const text = (raw: string): void => {
    let plain = decodeEntities(raw);
    if (!pre) {
      plain = plain.replace(/[ \t\r\n]+/g, ' ');
      // White space at the start of a line is markup, not text.
      if (owed || !out || out.endsWith('\n')) plain = plain.replace(/^ /, '');
    }
    write(plain);
  };

  let at = 0;
  for (const token of html.matchAll(TOKEN)) {
    text(html.slice(at, token.index));
    at = token.index + token[0].length;
    const tag = token[2]?.toLowerCase();
    if (!tag) continue;
    const closing = token[1] === '/';
    if (tag === 'br') owed = Math.min(owed + 1, 2);
    else if (BLOCKS.has(tag)) {
      owed = 2;
      if (tag === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1));
    } else if (tag === 'li') {
      owed = Math.max(owed === 2 && out ? 1 : owed, 1);
      if (!closing) write('• ');
    } else if (tag === 'a' && !closing) {
      const href = attribute(token[3], 'href') ?? '';
      breakLine();
      link = { start: out.length, href, handle: who(href) };
    } else if (tag === 'a' && link) {
      const shown = out.slice(link.start);
      if (link.handle !== null && shown) {
        mentions.push({
          start: link.start,
          end: out.length,
          userId: link.handle,
          ...(link.handle === self ? { self: true } : {}),
        });
      } else if (/^https?:/i.test(link.href) && !shown.startsWith('#')) {
        out = out.slice(0, link.start) + link.href;
      }
      link = null;
    }
  }
  text(html.slice(at));

  const end = out.trimEnd().length;
  return { text: out.slice(0, end), mentions: normalizeMentions(out.slice(0, end), mentions) };
}

/**
 * Leave out the mentions a direct status starts with: they are its address, not its text, and the
 * chat already shows who is in it. Only people of the chat are dropped, and never one in mid-sentence.
 */
export function stripAddressing(plain: PlainText, people: ReadonlySet<string>): PlainText {
  let cut = 0;
  for (const mention of plain.mentions ?? []) {
    if (plain.text.slice(cut, mention.start).trim() !== '' || !people.has(mention.userId)) break;
    cut = mention.end;
  }
  if (cut === 0) return plain;
  // "@ben: hello" and "@ben, hello" are addressing as well.
  const rest = /^[:,]?\s*/.exec(plain.text.slice(cut));
  cut += rest ? rest[0].length : 0;
  const text = plain.text.slice(cut);
  const moved = (plain.mentions ?? []).map((m) => ({ ...m, start: m.start - cut, end: m.end - cut }));
  return { text, mentions: normalizeMentions(text, moved.filter((m) => m.start >= 0)) };
}
