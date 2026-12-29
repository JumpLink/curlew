/** The conversation pane: mail and messenger history as bubbles, with a small chat composer. */

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import { ComposerBar } from '@gjsify/adwaita-extended';
import { _, fmt, parseForwarded, errorMessage } from '@curlew/protocol';
import type { ThreadCapabilities, ThreadFacts, ThreadFeature } from '@curlew/protocol';
import type { ConversationMessage, Mention, MessageReaction, ReplyTarget } from '@curlew/protocol';
import { configPath, findSearchMatches, normaliseSearchText, type MessageCursor } from '@curlew/store';

import { loadConfig, saveConfig } from '../core/config.ts';
import { emailChatHint, shouldShowEmailChatHint, withHintSeen } from './email-chat-model.ts';
import { hasContactPage } from './contact-page.ts';
import { clipMentions, mentionIndex, mentionMarkup, trimWithMentions } from './mention-model.ts';
import { showPicture, showSenderPicture } from './contact-picture.ts';
import type { ListEntry } from './conversation-list-model.ts';
import {
  canSend,
  clockTime,
  composerBlock,
  entryProtocolSubtitle,
  initials,
  protocolChoices,
  routeOptions,
  protocolIcon,
  protocolLabel,
  roomHint,
  singleChoice,
  threadFactsOf,
  type ProtocolChoice,
} from './conversation-list-model.ts';
import {
  attachmentLines,
  bubbleText,
  cursorOf,
  dayOf,
  dayStarts,
  deliveryMark,
  borrowedCarrier,
  defaultProtocolChoice,
  changesOfferedFor,
  type MessageChange,
  deleteHandleOf,
  editHandleOf,
  foldAlbums,
  liveChanges,
  MAX_ALBUM_PARTS,
  newOlder,
  PAGE_SIZE,
  protocolDividers,
  protocolRunStarts,
  quickReactionsOf,
  quoteOf,
  reactHandleOf,
  reactionsOfferedIn,
  reactionChip,
  replyDraftOf,
  senderRunStarts,
  type ShownMessage,
  subjectLabels,
  toggleOwnReaction,
  viaLabel,
  withOwnReaction,
  withPendingEdits,
  type PendingEdit,
  type ProtocolRun,
  type Quote,
  type MessageHandle,
  type ReactionChange,
  type ReplyDraft,
} from './conversation-model.ts';
import { attachmentList, type AttachmentHandlers } from './attachment-view.ts';
import { type Look, lookClasses } from '../core/lib/appearance.ts';
import { ChatBackground } from './chat-background.ts';
import type { AlbumItem } from './media-viewer.ts';
import { createSilentVideoHost } from './video-preview.ts';
import { anchoredValue, isAtEnd } from './scroll-anchor-model.ts';
import { isStickerOnly, leadsWithMedia, shownAttachments, type AttachmentKind } from './attachment-model.ts';
import { hasRichText, richMarkup } from './rich-text-model.ts';
import { canLocate } from './locate.ts';
import { openShareLocation } from './share-location.ts';
import { positionMessage } from './share-location-model.ts';
import type { AttachmentSource } from './attachment-store.ts';
import { fadedOverlay } from './fade-bin.ts';
import { bubbleMenuEntries, type BubbleMenuEntry } from './bubble-menu-model.ts';
import { prielKit } from './priel.ts';
import {
  partOf,
  pendingClientId,
  pendingRow,
  sendStateLabel,
  settledByPage,
  withPendingSends,
  type PendingSend,
} from './pending-send-model.ts';
import { bubbleActionRow } from './bubble-menu.ts';
import { guardTouchSelection, selectableForPointerOnly } from './bubble-select.ts';
import { createComposerFiles } from './composer-files.ts';
import { createMicrophone } from './microphone.ts';
import { transcriptBlock } from './transcribe-ui.ts';
import { createJob, dictationInsert, transcribableIndex, type Job } from './transcribe-model.ts';
import { currentOffer, probeOffer, workerInstall, workerTranscribe } from './transcribe-worker.ts';
import { loadCachedTranscript, recordTranscript } from './conversation-store.ts';
import { fetchAttachment } from './attachment-store.ts';
import { createEmojiButton } from './composer-input.ts';
import { smsCounterLine } from './sms-counter-model.ts';
import { type Drafts, prefilled } from './draft-model.ts';
import { timed } from './stall-probe.ts';
import type { PickedFile } from './composer-files-model.ts';

export interface ConversationView {
  page: Adw.NavigationPage;
  /** `keepComposer`: the same chat shown anew; the draft, reply, edit and protocol pick stay. */
  show(
    entry: ListEntry,
    messages: ShownMessage[],
    accountLabels: Map<string, string>,
    keepComposer?: boolean,
  ): void;
  /**
   * Merge a freshly read newest page into the open chat without rebuilding it: new messages go
   * below, edits, reactions, read marks and deletions change their rows in place. The scroll
   * position, the composer, the selection and open popovers stay. `rebuild` means the page does not
   * continue what is shown (call `show`), `busy` that the chat is still being built (try again).
   */
  update(fresh: ShownMessage[]): 'applied' | 'rebuild' | 'busy';
  /** Give the open chat its own colours and pattern; an empty look follows the app-wide setting. */
  setLook(look: Look): void;
  /** Open the emoji chooser of the composer (the screenshot hook `CURLEW_WINDOW_OPEN_EMOJI`). */
  openEmoji(): void;
  /** Open the context menu of the newest bubble (the stall-measurement hook `CURLEW_WINDOW_OPEN_BUBBLE`). */
  openBubbleMenu(): void;
  /** Is the newest message in view? The window marks the chat read only then. */
  isAtEnd(): boolean;
  /**
   * The text being searched and the ids of this chat's matching messages, newest first. Shows
   * "n of m" with previous/next and jumps to the newest match; empty `ids` or '' ends the search.
   */
  setSearch(text: string, ids: readonly string[]): void;
  /**
   * Put a text into the composer, as a link asked for (`sms:…?body=`), and pick the carrier of
   * that protocol when the chat has one. Nothing is sent: the person reads it first.
   */
  prefill(text: string, backend?: string): void;
}

const ROWS_PER_TURN = 8;

// Sets a bubble's text: links and light Markdown as markup, anything else as it came. The markup
// is well-formed by construction (every character is escaped, every tag closed), and it can use
// `<a>`, which `Pango.parse_markup` does not know, so it is not pre-checked.
/** What a bubble needs to make its mentions work: the name a person is known by, and what a click does. */
interface MentionHooks {
  nameOf: (mention: Mention) => string | null;
  open: (mention: Mention, name: string) => void;
}

// What each mention link of a label stands for. The `activate-link` handler is connected once per
// label; a later `setBodyText` (the "show more" expansion) only swaps the entry.
const mentionLinks = new WeakMap<
  Gtk.Label,
  { targets: Mention[]; shown: Map<number, string>; hooks: MentionHooks }
>();

function setBodyText(
  label: Gtk.Label,
  text: string,
  mentions?: readonly Mention[],
  hooks?: MentionHooks,
): void {
  if (mentions?.length && hooks) {
    const built = mentionMarkup(text, mentions, hooks.nameOf);
    if (built.targets.length > 0) {
      const known = mentionLinks.has(label);
      mentionLinks.set(label, { targets: built.targets, shown: new Map(), hooks });
      if (!known) {
        label.connect('activate-link', (_label, uri) => {
          const n = mentionIndex(uri);
          const entry = mentionLinks.get(label);
          const target = n === null ? undefined : entry?.targets[n];
          if (!entry || !target) return false;
          entry.hooks.open(target, entry.hooks.nameOf(target) ?? '');
          return true;
        });
      }
      label.set_markup(built.markup);
      return;
    }
  }
  if (hasRichText(text)) label.set_markup(richMarkup(text));
  else {
    label.set_use_markup(false);
    label.set_label(text);
  }
}

/** What is built for one message, kept so a later page can correct its day separator and subject. */
interface Built {
  row: Gtk.ListBoxRow;
  bubble: Gtk.Box;
  meta: Gtk.Box;
  reactions: Gtk.Box;
  separator: Gtk.ListBoxRow | null;
  protocolDivider: Gtk.ListBoxRow | null;
  subject: Gtk.Label | null;
  sender: Gtk.Box | null;
  badge: Gtk.Image | null;
  body: Gtk.Label | null;
  edited: Gtk.Label | null;
}

export function createConversationView(
  onSend: (
    text: string,
    choice: ProtocolChoice,
    files: PickedFile[],
    /** The name this send is made under (ADR 0021 §2); the pending bubble is keyed by it. */
    clientId: string,
    replyTo?: ReplyTarget,
  ) => Promise<ConversationMessage>,
  threadCapabilities: (facts: ThreadFacts) => ThreadCapabilities,
  onReact: (
    message: ShownMessage,
    handle: MessageHandle<ProtocolChoice>,
    change: ReactionChange,
  ) => Promise<void>,
  onEdit: (message: ShownMessage, handle: MessageHandle<ProtocolChoice>, text: string) => Promise<void>,
  onDelete: (message: ShownMessage, handle: MessageHandle<ProtocolChoice>) => Promise<void>,
  loadOlder: (entry: ListEntry, oldest: MessageCursor) => ShownMessage[],
  loadQuoted: (entry: ListEntry, remoteIds: readonly string[]) => ShownMessage[],
  openMedia: (source: AttachmentSource, kind: AttachmentKind, album?: readonly AlbumItem[]) => void,
  onRoute: (entry: ListEntry, backend: string | null) => void,
  onContact: (entry: ListEntry) => void,
  mentionTools: {
    nameOf: (backend: string, mention: Mention) => string | null;
    open: (backend: string, mention: Mention, name: string) => void;
  },
  drafts: Pick<Drafts, 'of' | 'set'>,
): ConversationView {
  let entry: ListEntry | null = null;
  const mentionHooks = (message: ShownMessage): MentionHooks => ({
    nameOf: (m) => mentionTools.nameOf(message.backend, m),
    open: (m, name) => mentionTools.open(message.backend, m, name),
  });
  // Mentions index the stored text; they hold only while the bubble shows exactly that text.
  const mentionsOfBubble = (
    message: ShownMessage,
    forwarded: boolean,
    written: string | null | undefined,
  ): Mention[] | undefined => {
    if (forwarded || message.notice || !message.mentions?.length || !written) return undefined;
    const trimmed = trimWithMentions(message.bodyText ?? '', message.mentions);
    return trimmed.text === written ? trimmed.mentions : undefined;
  };
  // The open thread decides what its controls offer (ADR 0015), not the backend alone.
  const threadCan =
    (feature: ThreadFeature) =>
    (backend: string): boolean =>
      threadCapabilities(entry ? threadFactsOf(entry, backend) : { backend })[feature];
  // The array is the caller's: a sent message is pushed onto it, an older page spliced in front.
  let messages: ShownMessage[] = [];
  let accountLabels = new Map<string, string>();
  let selectedChoice: ProtocolChoice | null = null;
  // Every carrier the open conversation can send through; a reply is offered only on one of them.
  let carriers: ProtocolChoice[] = [];
  let reply: ReplyDraft<ProtocolChoice> | null = null;
  let edit: { message: ShownMessage; originalText: string; handle: MessageHandle<ProtocolChoice> } | null =
    null;
  let sending = false;
  let composerBlocked = false;
  let generation = 0;
  const built = new Map<string, Built>();
  // Edits on their way to the network, by message id: a page read meanwhile still has the old text.
  const pendingEdits = new Map<string, PendingEdit>();
  // Sends on their way out, by client id (ADR 0021 §1): shown as bubbles no page read holds yet.
  // In this window's memory only — closing it loses the bubble, never the send.
  const pendingSends = new Map<string, PendingSend<ProtocolChoice>>();
  // Paging state. `ready` is false until the first page is built and scrolled to the end;
  // `prepending` is true from the spinner until the older rows have been laid out.
  let ready = false;
  let exhausted = false;
  let loading = false;
  let prepending = false;
  let lastUpper = 0;
  let spinner: Gtk.ListBoxRow | null = null;
  // Messages that replies quote but that are older than the pages loaded so far, by network id: a
  // quote shows them, and a click on it pages back until the real row exists.
  const quoteTargets = new Map<string, ShownMessage>();
  let jumpTo: string | null = null;
  let pendingFlash: string | null = null;

  const title = new Adw.WindowTitle({ title: _('Curlew') });
  const header = new Adw.HeaderBar();
  header.set_title_widget(title);
  // Pinning a merged person to one protocol; hidden for every other row.
  const route = new Gtk.MenuButton({
    iconName: 'view-more-symbolic',
    tooltipText: _('Choose how to reach this person'),
    visible: false,
  });
  const routeBox = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 2,
    marginTop: 6,
    marginBottom: 6,
  });
  route.set_popover(new Gtk.Popover({ autohide: true, child: routeBox }));
  header.pack_end(route);
  // The person's picture opens their contact page.
  const contactAvatar = new Adw.Avatar({ size: 32, showInitials: true });
  const contact = new Gtk.Button({ child: contactAvatar, tooltipText: _('Contact details'), visible: false });
  contact.add_css_class('flat');
  contact.add_css_class('circular');
  contact.connect('clicked', () => {
    if (entry) onContact(entry);
  });
  header.pack_start(contact);
  const history = new Gtk.ListBox({ selectionMode: Gtk.SelectionMode.NONE });
  history.add_css_class('navigation-sidebar');
  const scroller = new Gtk.ScrolledWindow({ hscrollbarPolicy: Gtk.PolicyType.NEVER, vexpand: true });
  scroller.set_child(history);
  // The pattern sits under the messages and takes no clicks.
  const backdrop = new Gtk.Overlay({ vexpand: true });
  const pattern = new ChatBackground();
  backdrop.set_child(pattern);
  backdrop.add_overlay(scroller);
  // A conversation with nothing in it says so, instead of showing the bare pattern like a failed load.
  const empty = new Adw.StatusPage({
    iconName: 'chat-message-new-symbolic',
    title: _('No messages yet'),
    valign: Gtk.Align.CENTER,
    canTarget: false,
    visible: false,
  });
  empty.add_css_class('compact');
  backdrop.add_overlay(empty);

  // The rounded bar: attach and voice at the start, emoji and carrier at the end, then send.
  const composer = new ComposerBar();
  const input = composer.entry;
  input.setPlaceholder(_('Write a message'));
  input.setAccessibleLabel(_('Write a message'));
  input.setLines(1, 5);
  const emojiButton = createEmojiButton(input);
  const picker = new Gtk.MenuButton({
    iconName: 'network-transmit-receive-symbolic',
    tooltipText: protocolLabel(''),
    visible: false,
    valign: Gtk.Align.END,
  });
  picker.add_css_class('circular');
  picker.add_css_class('flat');
  const pickerBox = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4 });
  const pickerPopover = new Gtk.Popover({ autohide: true, child: pickerBox });
  picker.set_popover(pickerPopover);
  const SEND_ACTION = { iconName: 'mail-send-symbolic', label: _('Send message') };
  const send = composer.actionButton;
  send.setAction(SEND_ACTION);
  composer.addEnd(emojiButton);
  composer.addEnd(picker);
  // A read-only field offers no emoji either.
  const setInputSensitive = (on: boolean): void => {
    input.setSensitive(on);
    emojiButton.set_visible(on);
  };

  // What the next message answers: the quote's look, one line, and a way to drop it again.
  const replyBar = new Gtk.Box({ spacing: 6, marginStart: 12, marginEnd: 6, marginTop: 6, visible: false });
  const replySlot = new Gtk.Box({ hexpand: true });
  const replyClose = new Gtk.Button({
    iconName: 'window-close-symbolic',
    tooltipText: _('Cancel reply'),
    valign: Gtk.Align.CENTER,
  });
  replyClose.add_css_class('flat');
  replyClose.add_css_class('circular');
  replyBar.append(replySlot);
  replyBar.append(replyClose);

  // The bar shown while editing one of the person's own messages.
  const editBar = new Gtk.Box({ spacing: 6, marginStart: 12, marginEnd: 6, marginTop: 6, visible: false });
  const editSlot = new Gtk.Box({ hexpand: true });
  const editClose = new Gtk.Button({
    iconName: 'window-close-symbolic',
    tooltipText: _('Cancel editing'),
    valign: Gtk.Align.CENTER,
  });
  editClose.add_css_class('flat');
  editClose.add_css_class('circular');
  editBar.append(editSlot);
  editBar.append(editClose);

  const content = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
  const hint = new Gtk.Label({ xalign: 0, marginStart: 12, marginEnd: 12, marginTop: 4, visible: false });
  hint.add_css_class('dim-label');
  hint.add_css_class('caption');
  // Once per mail account, above its first email chat: what an email chat is (dismissed for good).
  const chatBanner = new Adw.Banner({ title: emailChatHint(), buttonLabel: _('Got It'), revealed: false });
  chatBanner.connect('button-clicked', () => {
    chatBanner.set_revealed(false);
    if (!entry) return;
    try {
      const path = configPath();
      const config = loadConfig(path);
      config.ui.emailChatHintSeen = withHintSeen(config.ui.emailChatHintSeen, entry.accountId);
      saveConfig(config, path);
    } catch {
      // The hint is a convenience; it simply shows again next time.
    }
  });
  content.append(chatBanner);
  content.append(backdrop);
  // Toasts sit over the whole page, bottom bar included.
  const overlay = new Adw.ToastOverlay();
  const files = createComposerFiles({
    parent: () => (page.get_root() as Gtk.Window | null) ?? null,
    toast: (text) => overlay.add_toast(new Adw.Toast({ title: text, timeout: 4 })),
    onChange: () => {
      if (files.files().length > 0) borrow('attachments');
    },
    dropOn: content,
    pasteInto: input.textView,
    onLocation: () => shareLocation(),
    onOpen: (picture, pictures) => {
      // The files are on this machine, so the viewer asks no account for them.
      const album = pictures.map((file, index) => ({
        source: { ref: { accountId: '', backend: '' }, info: partOf(file, index) },
        kind: 'image' as const,
      }));
      const opened = album[pictures.indexOf(picture)];
      if (opened) openMedia(opened.source, opened.kind, album);
    },
  });
  let locatable = false;
  void canLocate().then((can) => {
    locatable = can;
    if (can) updateAttachable();
  });
  composer.addStart(files.button);
  const microphone = createMicrophone({
    toast: (text) => overlay.add_toast(new Adw.Toast({ title: text, timeout: 4 })),
    onRecorded: (file) => {
      borrow('voiceNotes');
      files.addRecorded(file);
    },
    insert: (spoken) => {
      const before = input.getText();
      input.setText(before + dictationInsert(spoken, before));
      input.grabFocus();
    },
  });
  composer.addStart(microphone.widget);
  // The buttons stay at the bottom edge while the field grows upward.
  files.button.set_valign(Gtk.Align.END);
  // Everything the person types into rides in one opaque bottom bar.
  const compose = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
  // Each part is a card of its own inside the bar.
  composer.set_margin_start(12);
  composer.set_margin_end(12);
  composer.set_margin_top(6);
  composer.set_margin_bottom(8);
  composer.add_css_class('curlew-surface');
  // The card is the surface and the part keeps its own margins as padding inside it.
  const floating = (part: Gtk.Widget): Gtk.Box => {
    const card = new Gtk.Box({ marginStart: 12, marginEnd: 12, marginTop: 4, visible: part.get_visible() });
    card.add_css_class('card');
    card.add_css_class('curlew-surface');
    card.append(part);
    part.bind_property('visible', card, 'visible', GObject.BindingFlags.SYNC_CREATE);
    return card;
  };
  hint.set_margin_bottom(4);
  for (const part of [hint, microphone.bar, files.strip, replyBar, editBar]) compose.append(floating(part));
  compose.append(composer);
  const toolbar = new Adw.ToolbarView();
  toolbar.add_top_bar(header);

  // Stepping through the matches of the sidebar's search. The counter ellipsizes, so the bar never
  // raises the minimum width of the content page.
  let searchText = '';
  let hitIds: string[] = [];
  let hitAt = 0;
  let pendingJump = false;
  const hitCounter = new Gtk.Label({
    xalign: 0,
    hexpand: true,
    ellipsize: Pango.EllipsizeMode.END,
    marginStart: 6,
  });
  hitCounter.add_css_class('heading');
  const olderHit = new Gtk.Button({
    iconName: 'go-up-symbolic',
    tooltipText: _('Next match'),
    valign: Gtk.Align.CENTER,
  });
  olderHit.add_css_class('flat');
  olderHit.update_property([Gtk.AccessibleProperty.LABEL], [_('Next match')]);
  const newerHit = new Gtk.Button({
    iconName: 'go-down-symbolic',
    tooltipText: _('Previous match'),
    valign: Gtk.Align.CENTER,
  });
  newerHit.add_css_class('flat');
  newerHit.update_property([Gtk.AccessibleProperty.LABEL], [_('Previous match')]);
  const endSearch = new Gtk.Button({
    iconName: 'window-close-symbolic',
    tooltipText: _('Stop stepping through matches'),
    valign: Gtk.Align.CENTER,
  });
  endSearch.add_css_class('flat');
  endSearch.update_property([Gtk.AccessibleProperty.LABEL], [_('Stop stepping through matches')]);
  const hitBar = new Gtk.Box({ spacing: 2, visible: false });
  hitBar.add_css_class('toolbar');
  for (const part of [hitCounter, olderHit, newerHit, endSearch]) hitBar.append(part);
  toolbar.add_top_bar(hitBar);
  toolbar.add_bottom_bar(compose);
  toolbar.set_content(content);
  // Header and composer both stay solid, so a message never runs under either (ADR 0013).
  const page = new Adw.NavigationPage({ title: _('Conversation'), tag: 'content' });
  overlay.set_child(toolbar);
  page.set_child(overlay);

  const adjustment = scroller.get_vadjustment();

  // The keys cover the bottom of the window on a phone shell that announces them (#558): Priel lifts
  // the composer by the overlap and keeps the history where it was. Without Priel, or without that
  // shell, nothing is attached and the window behaves as before.
  let keyboardInset: unknown = null;
  page.connect('notify::root', () => {
    const window = page.get_root() as Gtk.Window | null;
    const make = prielKit()?.newKeyboardInset ?? null;
    if (!window || !make || keyboardInset) return;
    try {
      keyboardInset = make(window, compose, scroller);
    } catch (error) {
      console.log(
        `curlew window: keyboard inset unavailable (${error instanceof Error ? error.message : error})`,
      );
    }
  });

  // Pictures are fetched from the mailbox, so they wait until the bubble is near the screen, a
  // couple per pass: a conversation of fifty photos must not open fifty connections at once.
  const waiting: Array<{ widget: Gtk.Widget; load: () => void }> = [];
  const STARTS_PER_PASS = 2;
  let passScheduled = false;
  const nearScreen = (widget: Gtk.Widget): boolean => {
    if (!widget.get_mapped() || widget.get_height() <= 0) return false;
    const [ok, rect] = widget.compute_bounds(scroller);
    if (!ok) return false;
    const page = scroller.get_height();
    return rect.get_y() + rect.get_height() > -page && rect.get_y() < page * 2;
  };
  const loadPass = () => {
    passScheduled = false;
    let started = 0;
    let i = 0;
    while (i < waiting.length && started < STARTS_PER_PASS) {
      const item = waiting[i]!;
      if (!nearScreen(item.widget)) {
        i++;
        continue;
      }
      waiting.splice(i, 1);
      item.load();
      started++;
    }
    if (started === STARTS_PER_PASS) schedulePass(400);
    return GLib.SOURCE_REMOVE;
  };
  const schedulePass = (delay = 50) => {
    if (passScheduled || waiting.length === 0) return;
    passScheduled = true;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, delay, loadPass);
  };
  const handlers: AttachmentHandlers = {
    view: openMedia,
    toast: (title) => overlay.add_toast(new Adw.Toast({ title, timeout: 6 })),
    silentVideo: createSilentVideoHost(scroller),
    whenVisible: (widget, load) => {
      waiting.push({ widget, load });
      schedulePass();
    },
  };

  const scrollToEnd = () => {
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      adjustment.set_value(adjustment.get_upper());
      return GLib.SOURCE_REMOVE;
    });
  };

  // Runs `done` once GTK has laid out what was just added: the frame clock ticks before it lays
  // out, so the second tick is the first one that sees the new `upper`.
  const afterLayout = (run: number, done: () => void) => {
    let ticks = 0;
    scroller.add_tick_callback(() => {
      if (run !== generation) return GLib.SOURCE_REMOVE;
      if (++ticks < 2) return GLib.SOURCE_CONTINUE;
      done();
      return GLib.SOURCE_REMOVE;
    });
  };

  const daySeparator = (day: string): Gtk.ListBoxRow => {
    const label = new Gtk.Label({
      label: day,
      marginStart: 12,
      marginEnd: 12,
      marginTop: 3,
      marginBottom: 3,
    });
    label.add_css_class('caption');
    // A pill of its own, so the date stays legible on the wallpaper.
    const pill = new Gtk.Box({ halign: Gtk.Align.CENTER, marginTop: 12, marginBottom: 6 });
    pill.add_css_class('card');
    pill.add_css_class('curlew-surface');
    pill.append(label);
    const row = new Gtk.ListBoxRow({ selectable: false, activatable: false });
    row.set_child(pill);
    return row;
  };

  const protocolDividerRow = (text: string): Gtk.ListBoxRow => {
    const label = new Gtk.Label({ label: text, xalign: 0.5, marginTop: 8, marginBottom: 4 });
    label.add_css_class('dim-label');
    label.add_css_class('caption');
    const row = new Gtk.ListBoxRow({ selectable: false, activatable: false });
    row.set_child(label);
    return row;
  };

  const padded = <T extends Gtk.Widget>(widget: T): T => {
    widget.set_margin_start(12);
    widget.set_margin_end(12);
    return widget;
  };

  // The bubble's first part gets the top padding, unless it is a picture block that runs to the edge.
  const padTop = (bubble: Gtk.Box): void => {
    let index = 0;
    for (let child = bubble.get_first_child(); child; child = child.get_next_sibling(), index++) {
      child.set_margin_top(index === 0 && !child.has_css_class('bleeds') ? 8 : 0);
    }
  };

  const subjectHeading = (subject: string): Gtk.Label => {
    const label = new Gtk.Label({ label: subject, xalign: 0, wrap: true, marginStart: 12, marginEnd: 12 });
    label.add_css_class('heading');
    return label;
  };

  // Who wrote the run of bubbles it opens: a small avatar with initials, like the list, and the name.
  const senderHeading = (name: string, message: ConversationMessage): Gtk.Box => {
    const box = new Gtk.Box({ spacing: 6, marginStart: 12, marginEnd: 12 });
    const avatar = new Adw.Avatar({ size: 20, text: name, showInitials: initials(name) !== '' });
    if (entry) showSenderPicture(avatar, entry, message.senderAddress);
    box.append(avatar);
    const label = new Gtk.Label({ label: name, xalign: 0, ellipsize: Pango.EllipsizeMode.END });
    label.add_css_class('caption-heading');
    label.add_css_class('accent');
    box.append(label);
    return box;
  };

  let pickerChoiceIcons: Array<{ choice: ProtocolChoice; icon: Gtk.Image }> = [];

  const updateSelectedIcon = (): void => {
    for (const { choice, icon } of pickerChoiceIcons) {
      icon.set_visible(choice === selectedChoice);
    }
  };

  // New content belongs to the person (ADR 0028): the paperclip and the microphone stay while any
  // carrier of the person can take it. A reply or an edit ties the draft to its own carrier.
  const candidates = (): ProtocolChoice[] =>
    reply ? [reply.choice] : edit ? [edit.handle.choice] : carriers;
  const anyCarrierCan = (feature: ThreadFeature): boolean => {
    const can = threadCan(feature);
    return (
      (selectedChoice !== null && can(selectedChoice.backend)) || candidates().some((c) => can(c.backend))
    );
  };

  // Files already picked go with the carrier chosen; a carrier that cannot attach drops them.
  const updateAttachable = (): void => {
    const carrying =
      selectedChoice !== null && !composerBlocked && threadCan('attachments')(selectedChoice.backend);
    const lent = (feature: ThreadFeature) =>
      borrowedCarrier(selectedChoice, candidates(), threadCan(feature));
    microphone.setAvailable({
      voice: !composerBlocked && anyCarrierCan('voiceNotes'),
      voiceLabel: (action) => viaLabel(action, lent('voiceNotes')),
      dictate: !composerBlocked,
    });
    const dropped = carrying ? 0 : files.setAttachable(false);
    // An edit replaces a text, and a place goes out alone.
    const location = locatable && !composerBlocked && !edit && selectedChoice !== null;
    files.setAttachable(
      !composerBlocked && anyCarrierCan('attachments'),
      location,
      viaLabel(_('Attach a file'), lent('attachments')),
    );
    const taker = lent('attachments') ?? selectedChoice;
    files.setDescribable(taker !== null && threadCan('descriptions')(taker.backend));
    if (dropped > 0) {
      overlay.add_toast(
        new Adw.Toast({
          title: fmt(_('{protocol} cannot send files; the attached files were removed'), {
            protocol: protocolLabel(selectedChoice?.backend ?? ''),
          }),
          timeout: 6,
        }),
      );
    }
  };

  const sameCarrier = (a: ProtocolChoice, b: ProtocolChoice): boolean =>
    a.backend === b.backend && a.accountId === b.accountId;

  const clearReply = (): void => {
    reply = null;
    replyBar.set_visible(false);
    let child = replySlot.get_first_child();
    while (child) {
      replySlot.remove(child);
      child = replySlot.get_first_child();
    }
    updateAttachable();
  };
  replyClose.connect('clicked', () => {
    clearReply();
    input.grabFocus();
  });

  const clearEdit = (): void => {
    edit = null;
    editBar.set_visible(false);
    let child = editSlot.get_first_child();
    while (child) {
      editSlot.remove(child);
      child = editSlot.get_first_child();
    }
    input.setPlaceholder(_('Write a message'));
    updateAttachable();
  };
  // What is typed is the chat's draft, except while the entry holds a sent message being edited.
  let restoring = false;
  const keepDraft = (): void => {
    if (restoring || edit || !entry) return;
    drafts.set(entry, {
      text: input.getText(),
      backend: selectedChoice?.backend ?? null,
      accountId: selectedChoice?.accountId ?? null,
    });
  };
  (input as GObject.Object).connect('changed' as never, keepDraft);
  /** Fill the entry with something that is not the chat's draft, or already is. */
  const fill = (text: string): void => {
    restoring = true;
    input.setText(text);
    restoring = false;
  };
  const showDraft = (): void => fill((entry && drafts.of(entry)?.text) ?? '');
  editClose.connect('clicked', () => {
    clearEdit();
    showDraft();
    input.grabFocus();
  });

  const updateSmsCounter = (): void =>
    composer.setStatus(smsCounterLine(selectedChoice?.backend, input.getText()));
  (input as GObject.Object).connect('changed' as never, updateSmsCounter);

  const selectChoice = (choice: ProtocolChoice): void => {
    // A reply is a link inside one network: another carrier cannot send it.
    if (reply && !sameCarrier(reply.choice, choice)) clearReply();
    // Editing is tied to one carrier too.
    if (edit && !sameCarrier(edit.handle.choice, choice)) clearEdit();
    selectedChoice = choice;
    picker.icon_name = choice.icon;
    picker.set_tooltip_text(protocolLabel(choice.backend));
    picker.update_property(
      [Gtk.AccessibleProperty.LABEL],
      [fmt(_('Send via {protocol}'), { protocol: protocolLabel(choice.backend) })],
    );
    updateSelectedIcon();
    updateAttachable();
    updateSmsCounter();
  };

  // A new-content feature the selected carrier lacks goes through the person's capable one, and the
  // picker and a toast show the switch before anything is sent (ADR 0028 §3, §4).
  const borrow = (feature: ThreadFeature): void => {
    const from = selectedChoice;
    const target = borrowedCarrier(from, candidates(), threadCan(feature));
    if (!target) return;
    selectChoice(target);
    overlay.add_toast(
      new Adw.Toast({
        title: fmt(_('Sending via {protocol}: {other} cannot send this'), {
          protocol: protocolLabel(target.backend),
          other: protocolLabel(from?.backend ?? ''),
        }),
        timeout: 6,
      }),
    );
  };

  const rebuildRoute = (shownEntry: ListEntry): void => {
    let child = routeBox.get_first_child();
    while (child) {
      const next = child.get_next_sibling();
      routeBox.remove(child);
      child = next;
    }
    const options = routeOptions(shownEntry);
    route.set_visible(options.length > 0);
    let group: Gtk.CheckButton | null = null;
    for (const option of options) {
      const button = new Gtk.CheckButton({
        label: option.label,
        active: option.active,
        marginStart: 12,
        marginEnd: 12,
        marginTop: 4,
        marginBottom: 4,
      });
      if (group) button.set_group(group);
      else group = button;
      button.connect('toggled', () => {
        if (!button.get_active() || option.active) return;
        route.popdown();
        onRoute(shownEntry, option.backend);
      });
      routeBox.append(button);
    }
  };

  const rebuildPicker = (choices: ProtocolChoice[]): void => {
    pickerChoiceIcons = [];
    let child = pickerBox.get_first_child();
    while (child) {
      const next = child.get_next_sibling();
      pickerBox.remove(child);
      child = next;
    }
    for (const choice of choices) {
      const row = new Gtk.Box({
        spacing: 12,
        marginStart: 12,
        marginEnd: 12,
        marginTop: 8,
        marginBottom: 8,
      });
      row.append(new Gtk.Image({ iconName: choice.icon, pixelSize: 16 }));
      const label = new Gtk.Label({
        label: accountLabels.get(choice.accountId) ?? choice.label,
        xalign: 0,
        hexpand: true,
      });
      row.append(label);
      const selectedIcon = new Gtk.Image({
        iconName: 'object-select-symbolic',
        pixelSize: 16,
        visible: false,
      });
      row.append(selectedIcon);
      pickerChoiceIcons.push({ choice, icon: selectedIcon });
      const button = new Gtk.Button({ child: row });
      button.add_css_class('flat');
      button.connect('clicked', () => {
        selectChoice(choice);
        keepDraft();
        pickerPopover.popdown();
      });
      pickerBox.append(button);
    }
  };

  // The message a reply points at: a bar, the author and a short excerpt, in theme colours only.
  const quoteLine = (author: string, excerpt: string, lines: number): Gtk.Box => {
    const text = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, hexpand: true });
    const name = new Gtk.Label({ label: author, xalign: 0, ellipsize: Pango.EllipsizeMode.END });
    name.add_css_class('caption-heading');
    // The author in the accent colour, as Fractal and Telegram tint a quote.
    name.add_css_class('accent');
    text.append(name);
    const line = new Gtk.Label({
      label: excerpt,
      xalign: 0,
      lines,
      wrap: true,
      wrapMode: Pango.WrapMode.WORD_CHAR,
      ellipsize: Pango.EllipsizeMode.END,
      maxWidthChars: 40,
    });
    line.add_css_class('caption');
    line.add_css_class('dim-label');
    text.append(line);
    const block = new Gtk.Box({ spacing: 8 });
    block.append(new Gtk.Separator({ orientation: Gtk.Orientation.VERTICAL }));
    block.append(text);
    return block;
  };

  const quoteBlock = (quote: Quote): Gtk.Widget => {
    const block = quoteLine(quote.author, quote.excerpt, 2);
    // A button would indent the quote by its padding; a click on the block does the same.
    block.set_tooltip_text(_('Show the quoted message'));
    block.set_cursor_from_name('pointer');
    const click = new Gtk.GestureClick();
    click.connect('released', () => scrollToMessage(quote.id));
    block.add_controller(click);
    block.update_property(
      [Gtk.AccessibleProperty.LABEL],
      [fmt(_('Reply to {author}: {excerpt}'), { author: quote.author, excerpt: quote.excerpt })],
    );
    return block;
  };

  // Brings a message that is on the page to the middle of the view; the history stays put when
  // the person scrolls on, so this never turns the scroll-to-end off by itself.
  const scrollToMessage = (id: string) => {
    const target = built.get(id)?.row;
    if (!target) {
      // Older than what is loaded: page back until it arrives (see `finish` in loadPage).
      if (!exhausted) {
        jumpTo = id;
        loadPage();
      } else {
        overlay.add_toast(new Adw.Toast({ title: _('The quoted message is no longer in the history') }));
      }
      return;
    }
    const { y, height } = target.get_allocation();
    const middle = y + height / 2 - adjustment.get_page_size() / 2;
    const top = Math.max(0, Math.min(middle, adjustment.get_upper() - adjustment.get_page_size()));
    adjustment.set_value(top);
  };

  // Matches inside the bubbles: the label's own text is searched, so rich text and mentions line up.
  const markHits = (label: Gtk.Label | null, needle: string): void => {
    if (!label) return;
    if (needle === '') {
      label.set_attributes(null);
      return;
    }
    const shown = label.get_text();
    const found = findSearchMatches(shown, needle, true);
    if (found.length === 0) {
      label.set_attributes(null);
      return;
    }
    const bytes = (text: string): number => new TextEncoder().encode(text).length;
    const list = new Pango.AttrList();
    for (const { start, end } of found) {
      const from = bytes(shown.slice(0, start));
      const to = from + bytes(shown.slice(start, end));
      for (const attr of [
        Pango.attr_background_new(0xffff, 0xc000, 0x2000),
        Pango.attr_background_alpha_new(0x6000),
        Pango.attr_weight_new(Pango.Weight.BOLD),
      ]) {
        attr.start_index = from;
        attr.end_index = to;
        list.insert(attr);
      }
    }
    label.set_attributes(list);
  };
  const markAllHits = (): void => {
    const needle = normaliseSearchText(searchText);
    for (const [id, one] of built) markHits(one.body, hitIds.includes(id) ? needle : '');
  };
  let flashed: Gtk.ListBoxRow | null = null;
  let flashTimer = 0;
  const stopFlash = (): void => {
    if (flashTimer !== 0) GLib.source_remove(flashTimer);
    flashTimer = 0;
    flashed?.unset_state_flags(Gtk.StateFlags.SELECTED);
    flashed = null;
  };
  // The row takes the theme's selection look for a moment: no CSS of our own.
  const flash = (row: Gtk.ListBoxRow): void => {
    stopFlash();
    flashed = row;
    row.set_state_flags(Gtk.StateFlags.SELECTED, false);
    flashTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
      flashTimer = 0;
      stopFlash();
      return GLib.SOURCE_REMOVE;
    });
  };
  const showHitPosition = (): void => {
    const text = fmt(_('{current} of {total}'), { current: String(hitAt + 1), total: String(hitIds.length) });
    hitCounter.set_label(text);
    hitCounter.update_property([Gtk.AccessibleProperty.LABEL], [text]);
  };
  const goToHit = (at: number): void => {
    if (hitIds.length === 0) return;
    hitAt = ((at % hitIds.length) + hitIds.length) % hitIds.length;
    showHitPosition();
    const id = hitIds[hitAt]!;
    scrollToMessage(id);
    pendingFlash = id;
    markAllHits();
    const row = built.get(id)?.row;
    if (row) {
      pendingFlash = null;
      flash(row);
    }
  };
  const setSearch = (text: string, ids: readonly string[]): void => {
    searchText = text;
    hitIds = [...ids];
    hitAt = 0;
    pendingJump = false;
    pendingFlash = null;
    hitBar.set_visible(hitIds.length > 0);
    if (hitIds.length === 0) stopFlash();
    markAllHits();
    if (hitIds.length === 0) return;
    showHitPosition();
    if (ready) goToHit(0);
    else pendingJump = true;
  };
  endSearch.connect('clicked', () => setSearch('', []));
  olderHit.connect('clicked', () => goToHit(hitAt + 1));
  newerHit.connect('clicked', () => goToHit(hitAt - 1));
  const hitKeys = new Gtk.ShortcutController();
  hitKeys.set_scope(Gtk.ShortcutScope.GLOBAL);
  for (const [keys, step] of [
    ['<Control>g', 1],
    ['<Control><Shift>g', -1],
  ] as const) {
    hitKeys.add_shortcut(
      new Gtk.Shortcut({
        trigger: Gtk.ShortcutTrigger.parse_string(keys),
        action: Gtk.CallbackAction.new(() => {
          if (hitIds.length === 0 || !page.get_mapped()) return false;
          goToHit(hitAt + step);
          return true;
        }),
      }),
    );
  }
  page.add_controller(hitKeys);

  const startReply = (draft: ReplyDraft<ProtocolChoice>): void => {
    selectChoice(draft.choice);
    clearReply();
    reply = draft;
    updateAttachable();
    replySlot.append(quoteLine(draft.author, draft.excerpt, 1));
    replyBar.update_property(
      [Gtk.AccessibleProperty.LABEL],
      [fmt(_('Reply to {author}: {excerpt}'), { author: draft.author, excerpt: draft.excerpt })],
    );
    replyBar.set_visible(true);
    input.grabFocus();
  };

  // One reaction at a time per message: a second tap while the first is on its way would race it.
  const reacting = new Set<string>();
  const react = (
    message: ShownMessage,
    handle: MessageHandle<ProtocolChoice>,
    emoji: string,
    showReactions: () => void,
  ): void => {
    if (reacting.has(message.id)) return;
    reacting.add(message.id);
    const change = toggleOwnReaction(message.reactions, emoji);
    onReact(message, handle, change)
      .then(() => {
        message.reactions = withOwnReaction(message.reactions, change.emoji);
        showReactions();
      })
      .catch((err: unknown) => {
        overlay.add_toast(
          new Adw.Toast({
            title: fmt(_('Reaction not sent: {error}'), {
              error: errorMessage(err),
            }),
            timeout: 6,
          }),
        );
      })
      .finally(() => reacting.delete(message.id));
  };

  const removeMessage = (message: ShownMessage): void => {
    const one = built.get(message.id);
    if (!one) return;
    if (one.separator) history.remove(one.separator);
    if (one.protocolDivider) history.remove(one.protocolDivider);
    history.remove(one.row);
    built.delete(message.id);
    const index = messages.findIndex((m) => m.id === message.id);
    if (index !== -1) messages.splice(index, 1);
  };

  const startEdit = (message: ShownMessage, handle: MessageHandle<ProtocolChoice>): void => {
    selectChoice(handle.choice);
    clearReply();
    clearEdit();
    const text = message.bodyText ?? '';
    edit = { message, originalText: text, handle };
    updateAttachable();
    input.setText(text);
    input.setPlaceholder(_('Edit message'));
    editSlot.append(quoteLine(_('You'), text, 1));
    editBar.update_property(
      [Gtk.AccessibleProperty.LABEL],
      [fmt(_('Editing your message: {excerpt}'), { excerpt: text })],
    );
    editBar.set_visible(true);
    input.grabFocus();
  };

  const confirmDelete = (message: ShownMessage, handle: MessageHandle<ProtocolChoice>): void => {
    const dialog = new Adw.AlertDialog({
      heading: _('Delete message?'),
      body: _('This will remove the message for everyone in the chat.'),
      closeResponse: 'cancel',
      defaultResponse: 'delete',
    });
    dialog.add_response('cancel', _('Cancel'));
    dialog.add_response('delete', _('Delete for everyone'));
    dialog.set_response_appearance('delete', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.connect('response', (_dlg, response) => {
      if (response !== 'delete') return;
      const builtMsg = built.get(message.id);
      if (!builtMsg) return;
      builtMsg.row.set_visible(false);
      builtMsg.separator?.set_visible(false);
      builtMsg.protocolDivider?.set_visible(false);
      onDelete(message, handle)
        .then(() => removeMessage(message))
        .catch((err: unknown) => {
          builtMsg.row.set_visible(true);
          builtMsg.separator?.set_visible(true);
          builtMsg.protocolDivider?.set_visible(true);
          overlay.add_toast(
            new Adw.Toast({
              title: fmt(_('Message not deleted: {error}'), {
                error: errorMessage(err),
              }),
              timeout: 6,
            }),
          );
        });
    });
    const root = page.get_root() as Gtk.Window | null;
    dialog.present(root);
  };

  // What the open chat allows beyond what a protocol can do: Saved Messages take no reaction,
  // Signal and WhatsApp close edit and delete after a while. The entries are not shown rather
  // than refused.
  const reactable = (backend: string): boolean =>
    threadCan('reactions')(backend) && reactionsOfferedIn(backend, entry?.self === true);
  const changeable =
    (change: MessageChange, can: (backend: string) => boolean, message: ShownMessage) =>
    (backend: string): boolean =>
      can(backend) && changesOfferedFor(backend, change, message, entry?.self === true, Date.now());

  // The emoji row, "Reply", "Edit", "Delete" and "Copy" for one bubble. Long press (touch) and right
  // click (pointer) open it; both run before the selectable text, which would otherwise keep the press.
  let openNewestBubble: () => void = () => {};
  // One job per voice note shown, so the menu and the block under the bubble share its state.
  const transcripts = new Map<string, Job>();
  const canTranscribe = (message: ShownMessage): boolean => {
    const job = transcripts.get(message.id);
    if (!job || (job.state.kind !== 'idle' && job.state.kind !== 'failed')) return false;
    const offer = currentOffer().kind;
    return offer === 'ready' || offer === 'needs-download';
  };
  const transcriptOf = (message: ShownMessage): Gtk.Widget | null => {
    // A send still pending or failed has no stored message yet: nothing to cache a transcript under.
    if (pendingClientId(message.id)) return null;
    const index = transcribableIndex(message.attachments);
    const info = message.attachments?.find((a) => (a.index ?? 0) === index);
    if (index === null || !info) return null;
    let cached: string | null = null;
    try {
      cached = loadCachedTranscript(message.id, index);
    } catch {
      cached = null;
    }
    const source = { ref: info.ref ?? message.ref, info };
    const job = createJob(
      {
        status: probeOffer,
        download: workerInstall,
        run: async (signal) => workerTranscribe(await fetchAttachment(source), signal),
        save: (result) => {
          try {
            recordTranscript(message.id, index, result);
          } catch {
            // The text is still shown; only the cache missed.
          }
        },
      },
      cached,
    );
    transcripts.set(message.id, job);
    return transcriptBlock(job);
  };

  interface BubbleChoices {
    handle: MessageHandle<ProtocolChoice> | null;
    entries: (BubbleMenuEntry & { label: string; action: () => void })[];
  }

  // Returns the widget that goes into the column: the card itself, or Priel's context bin around it.
  const attachBubbleActions = (
    card: Gtk.Box,
    message: ShownMessage,
    showReactions: () => void,
  ): Gtk.Widget => {
    // What this bubble offers right now; null when nothing applies. Read at every opening, never
    // cached, because the composer, the pending sends and the edit window change under a bubble.
    const choices = (): BubbleChoices | null => {
      const usable = composer.get_visible() && !composerBlocked;
      // A send of this window's own: there is no message on any network to reply to, react to or
      // edit, so the menu offers only what applies to a send that failed (ADR 0021 §5). While it
      // is still pending it offers neither — nothing can withdraw a send in progress.
      const ownSend = pendingSends.get(pendingClientId(message.id) ?? '');
      const draft = ownSend ? null : usable ? replyDraftOf(message, carriers, threadCan('replies')) : null;
      const handle = ownSend ? null : usable ? reactHandleOf(message, carriers, reactable) : null;
      const editHandle =
        ownSend || !usable
          ? null
          : editHandleOf(message, carriers, changeable('edit', threadCan('edits'), message));
      const deleteHandle =
        ownSend || !usable
          ? null
          : deleteHandleOf(message, carriers, changeable('delete', threadCan('deletes'), message));
      const retry = ownSend?.state === 'failed' ? ownSend.clientId : null;
      const text = message.bodyText?.trim() ?? '';
      if (!draft && !handle && !editHandle && !deleteHandle && !retry && !text && !canTranscribe(message))
        return null;
      const run: Record<string, [string, () => void]> = {
        reply: [_('Reply'), () => draft && startReply(draft)],
        edit: [_('Edit'), () => editHandle && startEdit(message, editHandle)],
        copy: [_('Copy'), () => card.get_clipboard().set(text)],
        delete: [_('Delete'), () => deleteHandle && confirmDelete(message, deleteHandle)],
        retry: [_('Retry'), () => retry && retryPending(retry)],
        // Not "Delete": nothing is deleted anywhere, the send is taken off this screen.
        discard: [_('Discard'), () => retry && discardPending(retry)],
        transcribe: [_('Transcribe'), () => void transcripts.get(message.id)?.request()],
      };
      const entries = bubbleMenuEntries({
        reply: !!draft,
        edit: !!editHandle,
        delete: !!deleteHandle,
        retry: !!retry,
        discard: !!retry,
        copy: !!text,
        transcribe: canTranscribe(message),
      }).map((entry) => {
        const [label, action] = run[entry.id]!;
        return { ...entry, label, action };
      });
      return { handle, entries };
    };

    // With Priel the bin owns the gestures and the keys; the menu is a GMenuModel whose actions
    // find their data in `current`, which `setup-menu` refreshes before every opening.
    const newBin = prielKit()?.newContextBin ?? null;
    const first = newBin ? choices() : null;
    if (newBin && first) {
      let current: BubbleChoices | null = first;
      const group = new Gio.SimpleActionGroup();
      const addAction = (
        name: string,
        activate: (parameter: GLib.Variant | null) => void,
        parameterType: GLib.VariantType | null = null,
      ): void => {
        const action = new Gio.SimpleAction({ name, parameterType });
        action.connect('activate', (_action: Gio.SimpleAction, parameter: GLib.Variant | null) =>
          activate(parameter),
        );
        group.add_action(action);
      };
      addAction(
        'react',
        (parameter) => {
          const handle = current?.handle;
          if (handle && parameter) react(message, handle, String(parameter.deepUnpack()), showReactions);
        },
        GLib.VariantType.new('s'),
      );
      const sync = (found: BubbleChoices): void => {
        for (const { id } of found.entries) {
          if (!group.lookup_action(id)) {
            addAction(id, () => current?.entries.find((entry) => entry.id === id)?.action());
          }
        }
      };
      const menuOf = (found: BubbleChoices): Gio.Menu => {
        const menu = new Gio.Menu();
        if (found.handle) {
          const emojis = new Gio.Menu();
          for (const emoji of quickReactionsOf(found.handle.choice.backend)) {
            const item = Gio.MenuItem.new(emoji, null);
            item.set_action_and_target_value('bubble.react', GLib.Variant.new_string(emoji));
            emojis.append_item(item);
          }
          const section = Gio.MenuItem.new_section(null, emojis);
          section.set_attribute_value('display-hint', GLib.Variant.new_string('horizontal-buttons'));
          menu.append_item(section);
        }
        if (found.entries.length > 0) {
          const list = new Gio.Menu();
          for (const entry of found.entries) {
            const item = Gio.MenuItem.new(entry.label, `bubble.${entry.id}`);
            item.set_icon(Gio.ThemedIcon.new(entry.icon));
            list.append_item(item);
          }
          menu.append_section(null, list);
        }
        return menu;
      };
      sync(first);
      const bin = newBin(card, menuOf(first));
      bin.insert_action_group('bubble', group);
      bin.onSetupMenu(() => {
        current = choices();
        if (current) sync(current);
        bin.menuModel = current ? menuOf(current) : new Gio.Menu();
      });
      openNewestBubble = () => timed('open bubble menu', () => bin.popup());
      guardTouchSelection(card);
      return bin;
    }

    const open = (gesture: Gtk.Gesture | null, x: number, y: number): void => {
      const found = choices();
      if (!found) return;
      gesture?.set_state(Gtk.EventSequenceState.CLAIMED);
      const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
      const popover = new Gtk.Popover({ autohide: true, hasArrow: false, child: box });
      const handle = found.handle;
      if (handle) {
        const emojis = new Gtk.Box({ spacing: 2, halign: Gtk.Align.CENTER });
        const own = message.reactions?.find((r) => r.own)?.emoji;
        for (const emoji of quickReactionsOf(handle.choice.backend)) {
          const button = new Gtk.Button({ label: emoji });
          button.add_css_class('flat');
          if (emoji === own) button.add_css_class('accent');
          button.update_property([Gtk.AccessibleProperty.LABEL], [emoji]);
          button.connect('clicked', () => {
            popover.popdown();
            react(message, handle, emoji, showReactions);
          });
          emojis.append(button);
        }
        box.append(emojis);
      }
      const entries = found.entries.map((entry) => ({
        ...entry,
        run: () => {
          popover.popdown();
          entry.action();
        },
      }));
      if (entries.length > 0) box.append(bubbleActionRow(entries));
      popover.set_parent(card);
      const spot = new Gdk.Rectangle({ x: Math.round(x), y: Math.round(y), width: 1, height: 1 });
      popover.set_pointing_to(spot);
      // The popover belongs to the card: it goes before the card does, after its own click is handled.
      popover.connect('closed', () => {
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
          popover.unparent();
          return GLib.SOURCE_REMOVE;
        });
      });
      timed('open bubble menu', () => popover.popup());
    };
    openNewestBubble = () => open(null, 20, 20);
    const longPress = new Gtk.GestureLongPress({
      touchOnly: true,
      propagationPhase: Gtk.PropagationPhase.CAPTURE,
    });
    longPress.connect('pressed', (gesture: Gtk.GestureLongPress, x: number, y: number) =>
      open(gesture, x, y),
    );
    const click = new Gtk.GestureClick({
      button: Gdk.BUTTON_SECONDARY,
      propagationPhase: Gtk.PropagationPhase.CAPTURE,
    });
    click.connect('pressed', (gesture: Gtk.GestureClick, _n: number, x: number, y: number) =>
      open(gesture, x, y),
    );
    card.add_controller(longPress);
    card.add_controller(click);
    guardTouchSelection(card);
    return card;
  };

  // The emoji under a bubble, wrapping; the person's own is tinted with the accent colour.
  const reactionRow = (
    message: ShownMessage,
    reactions: readonly MessageReaction[],
    showReactions: () => void,
  ): Gtk.Widget => {
    // A wrap box, not a flow box: its natural width is its chips', so the row sits flush with the
    // bubble's edge on either side.
    const flow = new Adw.WrapBox({
      childSpacing: 4,
      lineSpacing: 4,
      align: message.fromSelf ? 1 : 0,
      halign: message.fromSelf ? Gtk.Align.END : Gtk.Align.START,
    });
    for (const reaction of reactions) {
      const { text, tooltip } = reactionChip(reaction);
      const chip = new Gtk.Label({
        label: text,
        marginStart: 8,
        marginEnd: 8,
        marginTop: 2,
        marginBottom: 2,
      });
      chip.add_css_class('caption');
      if (reaction.own) chip.add_css_class('accent');
      const frame = new Gtk.Box();
      frame.add_css_class('card');
      frame.append(chip);
      frame.set_tooltip_text(tooltip);
      frame.update_property([Gtk.AccessibleProperty.LABEL], [`${reaction.emoji}, ${tooltip}`]);
      // Tapping a chip gives that emoji too, or takes the person's own back.
      const tap = new Gtk.GestureClick({ button: Gdk.BUTTON_PRIMARY });
      tap.connect('released', () => {
        const handle =
          composer.get_visible() && !composerBlocked ? reactHandleOf(message, carriers, reactable) : null;
        if (handle) react(message, handle, reaction.emoji, showReactions);
      });
      frame.add_controller(tap);
      if (reactHandleOf(message, carriers, reactable)) frame.set_cursor_from_name('pointer');
      flow.append(frame);
    }
    return flow;
  };

  // Builds the rows of one message; `position` is where the first goes in the list, -1 for the end.
  const addRow = (
    message: ShownMessage,
    subject: string | undefined,
    sender: string | undefined,
    run: ProtocolRun | undefined,
    divider: string | undefined,
    startsDay: boolean,
    position: number,
  ) => {
    // Clips a picture block to the bubble's rounded corners.
    const card = new Gtk.Box({ overflow: Gtk.Overflow.HIDDEN });
    if (!isStickerOnly(message)) card.add_css_class('card');
    // The person's own messages take the accent colour, as in Telegram and WhatsApp (ADR 0013); the
    // others get the opaque surface, which a chat's own primary tint recolours.
    // A sticker alone floats free of any bubble.
    if (isStickerOnly(message)) card.set_overflow(Gtk.Overflow.VISIBLE);
    else card.add_css_class(message.fromSelf ? 'curlew-own' : 'curlew-surface');
    // No padding of its own: text parts carry the side margins, a picture block runs to the edge.
    const bubble = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 4, marginBottom: 8 });
    card.append(bubble);
    // Holds the chips; rebuilt in place when the person's own reaction changes.
    const reactions = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
    reactions.add_css_class('reactions');
    const showReactions = (): void => {
      for (let child = reactions.get_first_child(); child; child = reactions.get_first_child()) {
        reactions.remove(child);
      }
      const chips = message.reactions ?? [];
      reactions.set_visible(chips.length > 0);
      if (chips.length > 0) reactions.append(reactionRow(message, chips, showReactions));
    };
    const holder = attachBubbleActions(card, message, showReactions);
    const senderBox = sender !== undefined ? senderHeading(sender, message) : null;
    if (senderBox) bubble.append(senderBox);
    const heading = subject ? subjectHeading(subject) : null;
    if (heading) bubble.append(heading);
    const quote = quoteOf(message, messages) ?? quoteOf(message, [...quoteTargets.values()]);
    if (quote) bubble.append(padded(quoteBlock(quote)));
    // Delta Chat's forward marker: only chat mail is read for it, and the header lines are not repeated.
    const forwarded = message.emailChat ? parseForwarded(message.bodyText) : null;
    if (forwarded) {
      const mark = new Gtk.Label({
        label: forwarded.from
          ? fmt(_('Forwarded from {sender}'), { sender: forwarded.from })
          : _('Forwarded'),
        xalign: 0,
        ellipsize: Pango.EllipsizeMode.END,
      });
      mark.add_css_class('caption-heading');
      mark.add_css_class('dim-label');
      bubble.append(padded(mark));
    }
    const written = (forwarded ? forwarded.text.trim() : message.bodyText?.trim()) || message.notice;
    const full =
      (written ||
        (message.hasAttachments
          ? attachmentLines(message.attachments).join('\n')
          : message.encrypted
            ? _('Encrypted message: it cannot be shown here')
            : _('No text body'))) + (message.bodyTruncated ? ' …' : '');
    // What is listed below the text stands for the attachments itself; the placeholder line is
    // only for a message whose parts the index does not know.
    const { shown, more } = shownAttachments(
      message.attachments,
      message.groupId ? MAX_ALBUM_PARTS : undefined,
    );
    const listed = shown.length > 0;
    const generic = message.hasAttachments && !listed;
    if (listed || generic) bubble.append(attachmentList(message.ref, shown, more, handlers, generic));
    const transcript = listed ? transcriptOf(message) : null;
    if (transcript) bubble.append(padded(transcript));
    // Text under a picture wraps at the picture's width, so the bubble does not grow past it.
    const textWidth = leadsWithMedia(shown) ? 30 : 56;
    let body: Gtk.Label | null = null;
    if (written || (!listed && !generic)) {
      const preview = bubbleText(full);
      const named = mentionsOfBubble(message, forwarded !== null, written);
      const label = new Gtk.Label({
        xalign: 0,
        wrap: true,
        // A long URL has no word break and would widen the bubble past the window.
        wrapMode: Pango.WrapMode.WORD_CHAR,
        selectable: true,
        maxWidthChars: textWidth,
      });
      selectableForPointerOnly(label);
      const hooks = mentionHooks(message);
      const mentions = clipMentions(named, preview.text.length);
      setBodyText(label, preview.clipped ? `${preview.text} …` : preview.text, mentions, hooks);
      body = label;
      bubble.append(
        padded(fadedOverlay(label, preview.clipped, () => setBodyText(label, full, named, hooks))),
      );
    }
    showReactions();
    // A send still on its way says so where its clock will be, and that text is the row's
    // accessible name too (ADR 0021 §4): a screen reader announces the state, not an empty time.
    const inFlight = pendingSends.get(pendingClientId(message.id) ?? '');
    const time = new Gtk.Label({
      label: inFlight ? sendStateLabel(inFlight.state) : clockTime(message.sentAt),
      xalign: 1,
    });
    time.add_css_class('caption');
    time.add_css_class(inFlight?.state === 'failed' ? 'error' : 'dim-label');
    if (inFlight) time.update_property([Gtk.AccessibleProperty.LABEL], [sendStateLabel(inFlight.state)]);
    const meta = new Gtk.Box({ spacing: 6, halign: Gtk.Align.END });
    let badge: Gtk.Image | null = null;
    if (run) {
      badge = new Gtk.Image({ iconName: protocolIcon(run.backend), pixelSize: 12 });
      badge.set_tooltip_text(protocolLabel(run.backend));
      meta.append(badge);
    }
    let edited: Gtk.Label | null = null;
    if (message.editedAt) {
      edited = new Gtk.Label({ label: _('edited'), xalign: 1 });
      edited.add_css_class('caption');
      edited.add_css_class('dim-label');
      meta.append(edited);
    }
    meta.append(time);
    // Only where the network reports it; a state no report gave would be a guess, so it shows nothing.
    const peerState = message.fromSelf ? deliveryMark(message) : null;
    if (peerState) {
      const mark = new Gtk.Image({ iconName: peerState.icon, pixelSize: 12 });
      mark.add_css_class(peerState.style);
      mark.set_tooltip_text(peerState.label);
      mark.update_property([Gtk.AccessibleProperty.LABEL], [peerState.label]);
      meta.append(mark);
    }
    bubble.append(padded(meta));
    padTop(bubble);

    const row = new Gtk.ListBoxRow({
      selectable: false,
      activatable: false,
      marginStart: 12,
      marginEnd: 12,
      // Close inside a run of one sender, apart where a new run opens with its name.
      marginTop: senderBox ? 10 : 2,
      marginBottom: 2,
    });
    // A long message stops short of the pane's full width on a wide window, so a line stays readable.
    const side = message.fromSelf ? Gtk.Align.END : Gtk.Align.START;
    // Reaction chips sit under the bubble on its side, tucked in from the edge like the messengers
    // people know, so the bubble holds only the message and its time.
    const column = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 2 });
    card.set_halign(side);
    holder.set_halign(side);
    reactions.set_halign(side);
    reactions.set_margin_start(8);
    reactions.set_margin_end(8);
    column.append(holder);
    column.append(reactions);
    const clamp = new Adw.Clamp({ maximumSize: 560, tighteningThreshold: 560, child: column });
    row.set_child(clamp);
    row.set_halign(message.fromSelf ? Gtk.Align.END : Gtk.Align.START);
    const separator = startsDay ? daySeparator(dayOf(message)) : null;
    const protocolDivider = divider ? protocolDividerRow(divider) : null;
    // Dividers and day separators go above their message: before it when appending, after it when
    // both are put in front at the same index.
    if (position === -1) {
      if (separator) history.insert(separator, -1);
      if (protocolDivider) history.insert(protocolDivider, -1);
      history.insert(row, -1);
    } else {
      history.insert(row, position);
      if (protocolDivider) history.insert(protocolDivider, position);
      if (separator) history.insert(separator, position);
    }
    built.set(message.id, {
      row,
      bubble,
      meta,
      reactions,
      badge,
      separator,
      protocolDivider,
      subject: heading,
      sender: senderBox,
      body,
      edited,
    });
  };

  // After a page went in front, its newest neighbour may no longer open a day, a topic or a run.
  const reconcile = (
    message: ConversationMessage,
    subject: string | undefined,
    sender: string | undefined,
    run: ProtocolRun | undefined,
    divider: string | undefined,
    startsDay: boolean,
  ) => {
    const one = built.get(message.id);
    if (!one) return;
    if (one.separator && !startsDay) {
      history.remove(one.separator);
      one.separator = null;
    } else if (!one.separator && startsDay) {
      one.separator = daySeparator(dayOf(message));
      history.insert(one.separator, one.row.get_index());
    }
    if (one.protocolDivider && divider === undefined) {
      history.remove(one.protocolDivider);
      one.protocolDivider = null;
    } else if (!one.protocolDivider && divider !== undefined) {
      one.protocolDivider = protocolDividerRow(divider);
      history.insert(one.protocolDivider, one.row.get_index());
    }
    if (run) {
      if (one.badge) {
        one.badge.icon_name = protocolIcon(run.backend);
        one.badge.set_tooltip_text(protocolLabel(run.backend));
      } else {
        one.badge = new Gtk.Image({ iconName: protocolIcon(run.backend), pixelSize: 12 });
        one.badge.set_tooltip_text(protocolLabel(run.backend));
        one.meta.prepend(one.badge);
      }
    } else if (one.badge) {
      one.meta.remove(one.badge);
      one.badge = null;
    }
    if (one.sender && sender === undefined) {
      one.bubble.remove(one.sender);
      one.sender = null;
    } else if (!one.sender && sender !== undefined) {
      one.sender = senderHeading(sender, message);
      one.bubble.prepend(one.sender);
    }
    one.row.set_margin_top(one.sender ? 10 : 2);
    if (one.subject && !subject) {
      one.bubble.remove(one.subject);
      one.subject = null;
    } else if (!one.subject && subject) {
      one.subject = subjectHeading(subject);
      one.bubble.prepend(one.subject);
    }
    padTop(one.bubble);
  };

  const updateBubbleText = (message: ShownMessage): void => {
    const one = built.get(message.id);
    if (!one) return;
    const text = message.bodyText?.trim() ?? '';
    // The new text goes where the old one was; without one, right above the time line.
    let before: Gtk.Widget | null = one.meta.get_prev_sibling();
    if (one.body) {
      // Remove the old faded overlay; rebuilding it refreshes the "Show more" button state.
      const oldOverlay = one.body.get_parent()?.get_parent();
      if (oldOverlay?.get_parent() === one.bubble) {
        before = oldOverlay.get_prev_sibling();
        one.bubble.remove(oldOverlay);
      }
    }
    const preview = bubbleText(text);
    const body = new Gtk.Label({
      xalign: 0,
      wrap: true,
      wrapMode: Pango.WrapMode.WORD_CHAR,
      selectable: true,
      maxWidthChars: 56,
    });
    selectableForPointerOnly(body);
    const trimmed = trimWithMentions(message.bodyText ?? '', message.mentions);
    const hooks = mentionHooks(message);
    setBodyText(
      body,
      preview.clipped ? `${preview.text} …` : preview.text,
      clipMentions(trimmed.mentions, preview.text.length),
      hooks,
    );
    // Gtk.Box.insert_child_after, not Gtk.Widget.insert_before: called on the bubble, the latter
    // reparents the BUBBLE into the new label's box, fails its assertion, and leaves the bubble
    // without any text until the row is rebuilt.
    one.bubble.insert_child_after(
      padded(fadedOverlay(body, preview.clipped, () => setBodyText(body, text, trimmed.mentions, hooks))),
      before,
    );
    one.body = body;
    padTop(one.bubble);
    if (message.editedAt && !one.edited) {
      const edited = new Gtk.Label({ label: _('edited'), xalign: 1 });
      edited.add_css_class('caption');
      edited.add_css_class('dim-label');
      one.meta.insert_child_after(edited, one.badge);
      one.edited = edited;
    } else if (!message.editedAt && one.edited) {
      // A failed first edit goes back to a message that was never edited.
      one.meta.remove(one.edited);
      one.edited = null;
    }
  };

  // Replies in `page` whose quoted message is in none of the `loaded` ones: read it from the index.
  const resolveQuotes = (
    forEntry: ListEntry,
    page: readonly ShownMessage[],
    loaded: readonly ShownMessage[],
  ) => {
    const have = new Set(loaded.map((message) => message.ref.remoteId));
    const wanted = new Set<string>();
    for (const message of page) {
      const target = message.replyToRemoteId;
      if (target && !have.has(target) && !quoteTargets.has(target)) wanted.add(target);
    }
    if (wanted.size === 0) return;
    try {
      for (const target of loadQuoted(forEntry, [...wanted])) {
        if (target.ref.remoteId) quoteTargets.set(target.ref.remoteId, target);
      }
    } catch {
      // The quote just stays out; opening the chat does not depend on it.
    }
  };

  const nearTop = () => adjustment.get_value() < adjustment.get_page_size() * 2;

  const loadPage = () => {
    const shownEntry = entry;
    const oldest = messages[0];
    if (!shownEntry || !oldest || !ready || exhausted || loading) return;
    loading = true;
    prepending = true;
    lastUpper = adjustment.get_upper();
    const spin = new Gtk.ListBoxRow({ selectable: false, activatable: false });
    spin.set_child(
      new Adw.Spinner({
        halign: Gtk.Align.CENTER,
        widthRequest: 32,
        heightRequest: 32,
        marginTop: 12,
        marginBottom: 12,
      }),
    );
    spinner = spin;
    history.insert(spin, 0);
    const run = generation;

    const finish = () => {
      if (spinner) history.remove(spinner);
      spinner = null;
      loading = false;
      afterLayout(run, () => {
        prepending = false;
        const wanted = jumpTo;
        if (wanted !== null) {
          if (built.has(wanted) || exhausted) {
            jumpTo = null;
            scrollToMessage(wanted);
            markAllHits();
            if (pendingFlash === wanted) {
              pendingFlash = null;
              const row = built.get(wanted)?.row;
              if (row) flash(row);
            }
            return;
          }
          loadPage();
          return;
        }
        markAllHits();
        if (nearTop()) loadPage();
      });
    };

    // The spinner gets a frame before the read blocks the loop.
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      if (run !== generation) return GLib.SOURCE_REMOVE;
      let fresh: ShownMessage[];
      try {
        const page = loadOlder(shownEntry, cursorOf(oldest));
        exhausted = page.length < PAGE_SIZE;
        fresh = foldAlbums(newOlder(messages, page));
        resolveQuotes(shownEntry, fresh, messages);
      } catch (err) {
        // Not retried until the conversation is opened again, or it would loop on every scroll.
        exhausted = true;
        overlay.add_toast(
          new Adw.Toast({
            title: fmt(_('Could not load older messages: {error}'), {
              error: errorMessage(err),
            }),
            timeout: 6,
          }),
        );
        finish();
        return GLib.SOURCE_REMOVE;
      }
      if (fresh.length === 0) {
        finish();
        return GLib.SOURCE_REMOVE;
      }
      const joinedAt = fresh.length;
      messages.splice(0, 0, ...fresh);
      const subjects = subjectLabels(messages);
      const starts = dayStarts(messages);
      const senders = senderRunStarts(messages, shownEntry.kind === 'group');
      const runs = protocolRunStarts(messages);
      const dividers = protocolDividers(messages);
      let next = joinedAt - 1;
      // Newest of the page first, each above the one before, so the rows grow upward from the
      // spinner and the person's place below them is the one that has to hold still.
      GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        if (run !== generation) return GLib.SOURCE_REMOVE;
        const stop = Math.max(next - ROWS_PER_TURN, -1);
        for (; next > stop; next--) {
          const message = messages[next]!;
          addRow(
            message,
            subjects.get(message.id),
            senders.get(message.id),
            runs.get(message.id),
            dividers.get(message.id),
            starts.has(message.id),
            1,
          );
        }
        if (next >= 0) return GLib.SOURCE_CONTINUE;
        const joined = messages[joinedAt]!;
        reconcile(
          joined,
          subjects.get(joined.id),
          senders.get(joined.id),
          runs.get(joined.id),
          dividers.get(joined.id),
          starts.has(joined.id),
        );
        finish();
        return GLib.SOURCE_REMOVE;
      });
      return GLib.SOURCE_REMOVE;
    });
  };

  // What came in front pushed the rows the person was reading down by the growth of `upper`.
  // A picture that arrives after the build changes the height; a person reading the newest
  // messages stays at the end, one who scrolled up keeps their place.
  let atEnd = true;
  adjustment.connect('notify::upper', () => {
    if (ready && !prepending && atEnd) scrollToEnd();
    if (prepending) {
      const upper = adjustment.get_upper();
      const grown = upper - lastUpper;
      lastUpper = upper;
      if (grown !== 0) adjustment.set_value(adjustment.get_value() + grown);
    }
    if (ready && nearTop()) loadPage();
    schedulePass();
  });
  adjustment.connect('value-changed', () => {
    if (ready) atEnd = isAtEnd(geometry());
    if (ready && nearTop()) loadPage();
    schedulePass();
  });
  // The window got taller or shorter (the on-screen keyboard, #558): `atEnd` still holds the answer
  // from before the resize, because a page-size change alone does not move the value.
  const geometry = () => ({
    value: adjustment.get_value(),
    upper: adjustment.get_upper(),
    pageSize: adjustment.get_page_size(),
  });
  adjustment.connect('notify::page-size', () => {
    if (ready && !prepending) {
      const target = anchoredValue(atEnd, geometry());
      if (target !== adjustment.get_value()) adjustment.set_value(target);
    }
    schedulePass();
  });

  /** True when this send's bubble belongs in the conversation `shown` stands for. */
  const belongsTo = (send: PendingSend<ProtocolChoice>, shown: ListEntry): boolean =>
    send.conversations.some((id) => shown.conversationIds.includes(id) || id === shown.id);

  /** The sends in flight whose bubbles the open conversation shows, oldest first. */
  const sendsHere = (): PendingSend<ProtocolChoice>[] => {
    const shown = entry;
    if (!shown || pendingSends.size === 0) return [];
    return [...pendingSends.values()].filter((send) => belongsTo(send, shown));
  };

  /** One message onto the end of the shown history, with the separators its position asks for. */
  const appendMessage = (message: ShownMessage): void => {
    const previous = messages[messages.length - 1] ?? null;
    const previousDay = dayOf(previous ?? message);
    messages.push(message);
    const day = dayOf(message);
    const run =
      previous === null || previous.backend !== message.backend ? { backend: message.backend } : undefined;
    const divider =
      previous && previous.backend !== message.backend
        ? fmt(_('Continuing via {protocol}'), { protocol: protocolLabel(message.backend) })
        : undefined;
    // The person's own message starts no sender run, and the next one from another starts its own.
    addRow(message, undefined, undefined, run, divider, day !== '' && day !== previousDay, -1);
  };

  /** One row rebuilt where it stands: a pending bubble that has become a failed one. */
  const replaceRow = (next: ShownMessage): void => {
    const shown = entry;
    const index = messages.findIndex((m) => m.id === next.id);
    if (index !== -1) messages[index] = next;
    const one = built.get(next.id);
    if (!one || !shown) return;
    const position = (one.separator ?? one.protocolDivider ?? one.row).get_index();
    if (one.separator) history.remove(one.separator);
    if (one.protocolDivider) history.remove(one.protocolDivider);
    history.remove(one.row);
    built.delete(next.id);
    addRow(
      next,
      subjectLabels(messages).get(next.id),
      senderRunStarts(messages, shown.kind === 'group').get(next.id),
      protocolRunStarts(messages).get(next.id),
      protocolDividers(messages).get(next.id),
      dayStarts(messages).has(next.id),
      position,
    );
  };

  /** The send is over: its entry and its temporary files go, and so does its bubble. */
  const dropPending = (clientId: string): PendingSend<ProtocolChoice> | null => {
    const send = pendingSends.get(clientId);
    if (!send) return null;
    pendingSends.delete(clientId);
    files.dispose(send.files);
    const row = messages.find((m) => pendingClientId(m.id) === clientId);
    if (row) removeMessage(row);
    return send;
  };

  /** The send did not get out (ADR 0021 §5): the bubble says so and offers Retry and Delete. */
  const failPending = (clientId: string, error: string): void => {
    const send = pendingSends.get(clientId);
    if (!send || send.state === 'failed') return;
    const next: PendingSend<ProtocolChoice> = { ...send, state: 'failed', error };
    pendingSends.set(clientId, next);
    replaceRow(pendingRow(next));
    overlay.add_toast(new Adw.Toast({ title: fmt(_('Message not sent: {error}'), { error }), timeout: 6 }));
  };

  /**
   * Hand one pending send to the network and wait for it. A resolved send swaps its own bubble for
   * the message it became; a send the index got to first (§3) finds its entry already gone and
   * leaves the row that replaced it alone.
   */
  const runPending = (send: PendingSend<ProtocolChoice>): void => {
    void onSend(send.text, send.choice, [...send.files], send.clientId, send.replyTo)
      .then((message) => {
        const live = pendingSends.get(send.clientId);
        if (!live) return;
        const shown = entry;
        dropPending(send.clientId);
        if (shown && belongsTo(live, shown)) {
          appendMessage(message);
          if (atEnd) scrollToEnd();
        }
      })
      .catch((err: unknown) => failPending(send.clientId, errorMessage(err)));
  };

  /** Send it again under the same name (§5): on XMPP the archive sees one message, not two. */
  const retryPending = (clientId: string): void => {
    const send = pendingSends.get(clientId);
    if (!send || send.state !== 'failed') return;
    const next: PendingSend<ProtocolChoice> = { ...send, state: 'pending' };
    delete next.error;
    pendingSends.set(clientId, next);
    replaceRow(pendingRow(next));
    runPending(next);
  };

  /** Take a failed send off this screen (§5). It says nothing about the network. */
  const discardPending = (clientId: string): void => {
    if (pendingSends.get(clientId)?.state !== 'failed') return;
    dropPending(clientId);
  };

  // A picture still being read belongs to this message: it waits for it (bounded) and goes on.
  const submit = () => files.afterReading(() => submitNow());

  const submitNow = () => {
    const text = input.getText().trim();
    const picked = files.files();
    if (edit) {
      if (!text || sending) return;
      sending = true;
      setInputSensitive(false);
      send.set_sensitive(false);
      send.set_child(new Adw.Spinner());
      const { message, originalText, handle } = edit;
      const editedIn = entry?.id;
      const next = { ...message, bodyText: text, editedAt: new Date().toISOString() };
      pendingEdits.set(message.id, { bodyText: text, editedAt: next.editedAt });
      updateBubbleText(next);
      clearEdit();
      void onEdit(next, handle, text)
        .then(() => {
          pendingEdits.delete(message.id);
          message.bodyText = text;
          message.editedAt = next.editedAt;
          if (entry?.id === editedIn) showDraft();
        })
        .catch((err: unknown) => {
          pendingEdits.delete(message.id);
          const shownNow = messages.find((m) => m.id === message.id) ?? message;
          updateBubbleText({ ...shownNow, bodyText: originalText, editedAt: message.editedAt });
          if (entry?.id === editedIn) fill(text);
          overlay.add_toast(
            new Adw.Toast({
              title: fmt(_('Message not edited: {error}'), {
                error: errorMessage(err),
              }),
              timeout: 6,
            }),
          );
        })
        .finally(() => {
          sending = false;
          setInputSensitive(true);
          send.set_sensitive(true);
          send.setAction(SEND_ACTION);
          input.grabFocus();
        });
      return;
    }
    if ((!text && picked.length === 0) || !entry || !selectedChoice) return;
    // The bubble appears now and the composer is free again at once (ADR 0021 §4): the person can
    // write the next message while this one is still on its way out. Nothing waits on the network.
    const replyTo = reply && sameCarrier(reply.choice, selectedChoice) ? reply.target : undefined;
    // Taken over from the composer: a pasted picture must outlive the chip it was shown as.
    const pending = pendingFor(entry, selectedChoice, text, files.release(), replyTo);
    input.setText('');
    clearReply();
    showPending(pending);
    input.grabFocus();
    runPending(pending);
  };
  const pendingFor = (
    to: ListEntry,
    choice: ProtocolChoice,
    text: string,
    withFiles: PendingSend<ProtocolChoice>['files'] = [],
    replyTo?: ReplyTarget,
  ): PendingSend<ProtocolChoice> => ({
    clientId: GLib.uuid_string_random(),
    choice,
    backend: choice.backend,
    accountId: choice.accountId,
    conversations: to.conversationIds.length > 0 ? [...to.conversationIds] : [to.id],
    text,
    files: withFiles,
    ...(replyTo ? { replyTo } : {}),
    startedAt: new Date().toISOString(),
    state: 'pending',
  });
  const showPending = (pending: PendingSend<ProtocolChoice>): void => {
    pendingSends.set(pending.clientId, pending);
    if (!entry || !belongsTo(pending, entry)) return;
    appendMessage(pendingRow(pending));
    scrollToEnd();
  };
  // A place goes out alone: the typed text, its files and a reply stay in the composer. Chat and
  // network are the ones the dialog named, whatever is open when the position arrives.
  const shareLocation = (): void => {
    const [to, choice] = [entry, selectedChoice];
    if (!to || !choice) return;
    const native = threadCan('locations')(choice.backend);
    openShareLocation({
      parent: page,
      sendLabel: fmt(_('Send via {protocol}'), { protocol: protocolLabel(choice.backend) }),
      onSend: (position) => {
        const text = positionMessage(position, native);
        if (text === null) return;
        const pending = pendingFor(to, choice, text);
        showPending(pending);
        runPending(pending);
      },
    });
  };
  send.connect('clicked', submit);
  // A signal registered through `registerClass` is not in the generated signatures.
  (input as GObject.Object).connect('submit' as never, () => submit());

  let lookApplied: string[] = [];
  return {
    page,
    isAtEnd() {
      return ready && atEnd;
    },
    setSearch,
    openBubbleMenu() {
      openNewestBubble();
    },
    openEmoji() {
      timed('open emoji picker', () => emojiButton.popup());
    },
    setLook(look) {
      for (const name of lookApplied) toolbar.remove_css_class(name);
      lookApplied = lookClasses(look);
      for (const name of lookApplied) toolbar.add_css_class(name);
      pattern.setPattern(look.background ?? null);
    },
    update(page) {
      const shownEntry = entry;
      if (!shownEntry) return 'rebuild';
      if (!ready || loading || prepending) return 'busy';
      const fresh = withPendingEdits(foldAlbums(page), pendingEdits);
      // A send whose real message this page holds is over (ADR 0021 §3). Its bubble goes BEFORE
      // the diff: the confirmed row is then appended after the last real message instead of
      // landing above a pending bubble, which the diff would read as a late arrival and rebuild.
      for (const clientId of settledByPage(sendsHere(), fresh).keys()) dropPending(clientId);
      const diff = liveChanges(messages, withPendingSends(fresh, sendsHere()));
      if (diff.rebuild) return 'rebuild';
      if (diff.added.length + diff.changed.length + diff.removed.length === 0) return 'applied';
      resolveQuotes(shownEntry, [...diff.added, ...diff.changed], [...messages, ...diff.added]);
      // Rows of a changed message are replaced where they are; the neighbours keep theirs. Taken
      // out bottom first, so each position is read before any row above it moves; put back top
      // first below, so each lands where it was.
      const positions = new Map<string, number>();
      for (const message of [...diff.changed].reverse()) {
        const one = built.get(message.id);
        if (!one) continue;
        positions.set(message.id, (one.separator ?? one.protocolDivider ?? one.row).get_index());
        if (one.separator) history.remove(one.separator);
        if (one.protocolDivider) history.remove(one.protocolDivider);
        history.remove(one.row);
        built.delete(message.id);
      }
      const gone = new Set(diff.removed);
      for (const id of gone) {
        const message = messages.find((m) => m.id === id);
        if (message) removeMessage(message);
      }
      const changedById = new Map(diff.changed.map((m) => [m.id, m]));
      messages = messages.map((m) => changedById.get(m.id) ?? m);
      messages.push(...diff.added);
      empty.set_visible(messages.length === 0);
      const subjects = subjectLabels(messages);
      const starts = dayStarts(messages);
      const senders = senderRunStarts(messages, shownEntry.kind === 'group');
      const runs = protocolRunStarts(messages);
      const dividers = protocolDividers(messages);
      const build = (message: ShownMessage, position: number) =>
        addRow(
          message,
          subjects.get(message.id),
          senders.get(message.id),
          runs.get(message.id),
          dividers.get(message.id),
          starts.has(message.id),
          position,
        );
      // Top first: a row put back shifts only the ones below it.
      for (const message of diff.changed) {
        const position = positions.get(message.id);
        if (position !== undefined) build(message, position);
      }
      for (const message of diff.added) build(message, -1);
      // Whatever follows a removed message may now open a day or a run.
      if (gone.size > 0) {
        for (const message of messages) {
          if (!built.has(message.id)) continue;
          reconcile(
            message,
            subjects.get(message.id),
            senders.get(message.id),
            runs.get(message.id),
            dividers.get(message.id),
            starts.has(message.id),
          );
        }
      }
      return 'applied';
    },
    prefill(text, backend) {
      const choice = backend === undefined ? undefined : carriers.find((c) => c.backend === backend);
      if (choice) selectChoice(choice);
      if (text !== '') input.setText(prefilled(input.getText(), text));
      input.grabFocus();
    },
    show(nextEntry, nextMessages, nextLabels, keepComposer = false) {
      entry = nextEntry;
      rebuildRoute(nextEntry);
      // A rebuild keeps the sends in flight: the bubble is this window's, not the index's, so a
      // chat shown anew shows them again (ADR 0021 §1).
      messages = withPendingSends(withPendingEdits(foldAlbums(nextMessages), pendingEdits), sendsHere());
      accountLabels = nextLabels;
      title.set_title(nextEntry.title);
      title.set_subtitle(entryProtocolSubtitle(nextEntry, nextLabels));
      contact.set_visible(hasContactPage(nextEntry));
      contact.set_tooltip_text(nextEntry.kind === 'group' ? _('Group details') : _('Contact details'));
      contactAvatar.set_text(nextEntry.title);
      contactAvatar.set_custom_image(null);
      showPicture(contactAvatar, nextEntry);
      let hintSeen: string[] | undefined;
      try {
        hintSeen = loadConfig(configPath()).ui.emailChatHintSeen;
      } catch {
        hintSeen = undefined;
      }
      chatBanner.set_revealed(shouldShowEmailChatHint(nextEntry, hintSeen));
      if (!keepComposer) setSearch('', []);
      history.remove_all();
      built.clear();
      empty.set_visible(nextMessages.length === 0);
      waiting.length = 0;
      atEnd = true;
      const choices = protocolChoices(nextEntry);
      const only = singleChoice(nextEntry);
      const blocked = composerBlock(nextEntry);
      // A blocked composer stays visible but insensitive, so the hint can say why.
      const sendable = canSend(nextEntry);
      composer.set_visible(sendable || blocked !== null);
      const roomLine = blocked ?? roomHint(nextEntry);
      hint.set_label(roomLine ?? '');
      hint.set_visible((sendable || blocked !== null) && roomLine !== null);
      setInputSensitive(blocked === null);
      send.set_sensitive(blocked === null);
      composerBlocked = blocked !== null;
      // A rebuild of the same chat (live update) keeps what the person is writing and the
      // protocol they picked; opening a chat brings back what was typed there and not sent.
      const picked =
        keepComposer && selectedChoice
          ? choices.find((c) => JSON.stringify(c) === JSON.stringify(selectedChoice))
          : undefined;
      const draft = keepComposer ? null : drafts.of(nextEntry);
      if (!keepComposer) {
        files.clear();
        clearReply();
        clearEdit();
        showDraft();
      }
      if (choices.length > 1) {
        const drafted =
          draft && choices.find((c) => c.backend === draft.backend && c.accountId === draft.accountId);
        selectedChoice = picked ?? drafted ?? defaultProtocolChoice(messages, choices);
        rebuildPicker(choices);
        picker.set_visible(true);
      } else if (only) {
        selectedChoice = only;
        picker.set_visible(false);
      } else {
        selectedChoice = null;
        picker.set_visible(false);
      }
      carriers = choices.length > 0 ? choices : only ? [only] : [];
      if (selectedChoice) selectChoice(selectedChoice);
      else {
        updateAttachable();
        updateSmsCounter();
      }
      const subjects = subjectLabels(messages);
      const starts = dayStarts(messages);
      const senders = senderRunStarts(messages, nextEntry.kind === 'group');
      const runs = protocolRunStarts(messages);
      const dividers = protocolDividers(messages);
      const shown = [...messages];
      quoteTargets.clear();
      jumpTo = null;
      resolveQuotes(nextEntry, shown, shown);
      const run = ++generation;
      // A newer show() ends every older build and page load; their callbacks see the new generation.
      ready = false;
      exhausted = nextMessages.length < PAGE_SIZE;
      loading = false;
      prepending = false;
      spinner = null;
      let next = 0;
      // A few rows per main-loop turn, so the window keeps repainting and answering while a long
      // history is built; the first page alone is scrolled to the end.
      GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        if (run !== generation) return GLib.SOURCE_REMOVE;
        const stop = Math.min(next + ROWS_PER_TURN, shown.length);
        for (; next < stop; next++) {
          const message = shown[next]!;
          addRow(
            message,
            subjects.get(message.id),
            senders.get(message.id),
            runs.get(message.id),
            dividers.get(message.id),
            starts.has(message.id),
            -1,
          );
        }
        scrollToEnd();
        if (next < shown.length) return GLib.SOURCE_CONTINUE;
        afterLayout(run, () => {
          adjustment.set_value(adjustment.get_upper());
          ready = true;
          if (pendingJump) {
            pendingJump = false;
            goToHit(0);
          } else if (nearTop()) loadPage();
        });
        return GLib.SOURCE_REMOVE;
      });
    },
  };
}
