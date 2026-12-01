import { createHash } from "node:crypto";
import type { HentOutcome, InboundMessage } from "../../agent/src/protocol";

export class HentAdapterError extends Error {}

export function startCursor(raw: string | undefined): number {
  if (raw === undefined || !/^(0|[1-9]\d{0,15})$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new HentAdapterError("an explicit verified journal cursor is required: --start-cursor N");
  }
  return Number(raw);
}

export type JournalEvent = {
  readonly seq: number;
  readonly kind: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly authorIsSelf: boolean;
  readonly content: string;
  readonly referencedMessageId: string | null;
  readonly attachments: readonly unknown[];
  readonly createdAt: string;
};

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HentAdapterError("expected JSON object");
  return Object.fromEntries(Object.entries(value));
}

export function journalEvent(value: unknown): JournalEvent {
  const e = record(value);
  const { seq, kind, channelId, messageId, authorId, authorName, authorIsSelf, content, referencedMessageId, attachments, createdAt } = e;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 ||
    typeof kind !== "string" || typeof channelId !== "string" || typeof messageId !== "string" ||
    typeof authorId !== "string" || typeof authorName !== "string" || typeof authorIsSelf !== "boolean" ||
    typeof content !== "string" || (referencedMessageId !== null && typeof referencedMessageId !== "string") ||
    !Array.isArray(attachments) || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) {
    throw new HentAdapterError("malformed Hent journal event");
  }
  return { seq, kind, channelId, messageId, authorId, authorName, authorIsSelf, content, referencedMessageId, attachments, createdAt };
}

const context = (e: JournalEvent) => JSON.stringify({
  messageId: e.messageId, authorId: e.authorId, authorName: e.authorName, own: e.authorIsSelf,
  kind: e.kind, content: e.content, replyTo: e.referencedMessageId, attachments: e.attachments, at: e.createdAt,
});

export class HentCursor {
  constructor(private readonly channel: string, private cursor: number) {}

  get ack(): number { return this.cursor; }

  async consume(page: unknown, deliver: (event: JournalEvent) => Promise<void>): Promise<void> {
    const { events, cursor } = record(page);
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < this.cursor || !Array.isArray(events)) {
      throw new HentAdapterError("invalid or regressed Hent inbox cursor");
    }
    const batch = events.map(journalEvent);
    if (batch.some((e, i) => e.seq <= (batch[i - 1]?.seq ?? cursor))) throw new HentAdapterError("Hent inbox is out of sequence");
    this.cursor = cursor;
    for (const event of batch) {
      if (event.channelId === this.channel && event.kind === "message_create" && !event.authorIsSelf) await deliver(event);
      this.cursor = event.seq;
    }
  }
}

export function workerMessage(e: JournalEvent, history: readonly JournalEvent[]): InboundMessage {
  const recent = history.filter((h) => h.channelId === e.channelId && h.seq < e.seq).map(context).join("\n");
  return {
    type: "message", chatId: e.channelId, chatKind: "group", messageId: e.messageId,
    senderId: e.authorId, senderName: e.authorName, ts: Math.floor(Date.parse(e.createdAt) / 1000),
    text: context(e), ...(recent ? { history: recent.slice(-36_000) } : {}),
  };
}

export type HentCommand = (args: readonly string[]) => Promise<string>;
type OutcomeLog = (event: string, fields: Record<string, string | number | boolean>) => void;

export async function deliverOutcome(outcome: HentOutcome, command: HentCommand, log: OutcomeLog): Promise<void> {
  if (outcome.type === "skip") {
    await command(["skip", outcome.replyTo]);
    return;
  }
  await command(["typing", "--to", outcome.chatId, "--for", "30"]).catch(() => log("hent_typing_failed", { messageId: outcome.replyTo }));
  let path: string | undefined;
  if (outcome.affect && process.env.HENT_ENABLED !== "0") {
    try {
      const pick = record(JSON.parse(await command(["media", "--channel", outcome.chatId, "--text", outcome.text, "--affect", outcome.affect, "--json"])));
      if (typeof pick.path === "string" && pick.path) path = pick.path;
      if (pick.generate === true) log("hent_generation_unavailable", { messageId: outcome.replyTo, reuse: !!path });
    } catch {
      log("hent_media_failed", { messageId: outcome.replyTo });
    }
  }
  // The same source always gets the same send nonce, including after a process restart.
  const nonce = createHash("sha256").update(`talk-pi:${outcome.chatId}:${outcome.replyTo}`).digest("hex").slice(0, 22);
  const args = ["send", "--to", outcome.chatId, "--reply-to", outcome.replyTo, "--text", outcome.text, "--nonce", nonce];
  if (!path) await command(args);
  else {
    try {
      await command([...args, "--file", path]);
    } catch {
      log("hent_attachment_send_failed", { messageId: outcome.replyTo });
      await command(args); // Same nonce even if the attachment outcome was ambiguous.
    }
  }
}
