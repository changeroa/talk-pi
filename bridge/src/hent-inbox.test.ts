import { expect, test } from "bun:test";
import { deliverOutcome, HentCursor, startCursor, workerMessage } from "./hent-inbox";
import type { JournalEvent } from "./hent-inbox";

const event = (seq: number, extras: Partial<JournalEvent> = {}): JournalEvent => ({
  seq, kind: "message_create", channelId: "nitro", messageId: `${seq}`, authorId: "author", authorName: "Name",
  authorIsSelf: false, content: "Hello", referencedMessageId: null, attachments: [], createdAt: "2026-12-01T00:00:00Z", ...extras,
});

test("the launch requires an explicit safe cursor, including when the cursor is zero", () => {
  expect(startCursor("0")).toBe(0);
  for (const value of [undefined, "-1", "1.5", "9007199254740992"]) expect(() => startCursor(value)).toThrow("explicit verified");
});

test("only target channel creations reach the Worker and the cursor stops before a failed delivery", async () => {
  const cursor = new HentCursor("nitro", 10);
  const ids: string[] = [];
  const batch = { cursor: 10, events: [event(11, { channelId: "guest" }), event(12, { kind: "message_update" }), event(13, { authorIsSelf: true }), event(14), event(15)] };
  await expect(cursor.consume(batch, async (item) => {
    if (item.seq === 15) throw new Error("send failed");
    ids.push(item.messageId);
  })).rejects.toThrow("send failed");
  expect(cursor.ack).toBe(14);
  await cursor.consume({ cursor: 14, events: [event(15)] }, async (item) => { ids.push(item.messageId); });
  expect(cursor.ack).toBe(15);
  expect(ids).toEqual(["14", "15"]);
});

test("history never gives a current or future event or another channel to the Worker", () => {
  const msg = workerMessage(event(14), [event(11), event(12, { channelId: "guest" }), event(14), event(15)]);
  expect(msg.history?.split("\n").map((line) => JSON.parse(line).messageId)).toEqual(["11"]);
});

test("native-generation fallback uses the picked file and duplicates preserve the same Discord send nonce", async () => {
  const sent = new Map<string, string>();
  const skipped: string[] = [];
  const run = async ([cmd, ...args]: readonly string[]) => {
    if (cmd === "skip") skipped.push(args[0]);
    if (cmd === "media") return JSON.stringify({ generate: true, path: "/cached.png", references: ["/base.png"] });
    if (cmd === "send") {
      const nonceAt = args.indexOf("--nonce");
      const fileAt = args.indexOf("--file");
      if (nonceAt === -1 || !args[nonceAt + 1]) throw new Error("missing nonce");
      const nonce = args[nonceAt + 1];
      if (!sent.has(nonce)) sent.set(nonce, fileAt === -1 ? "(text)" : args[fileAt + 1]);
    }
    return "";
  };
  const outcome = { type: "reply" as const, chatId: "nitro", replyTo: "14", text: "Reply", affect: `${new Array(24).fill(0).join(",")}|70` };
  await deliverOutcome(outcome, run, () => {});
  await deliverOutcome(outcome, run, () => {});
  await deliverOutcome({ type: "skip", chatId: "nitro", replyTo: "15" }, run, () => {});
  expect([...sent.values()]).toEqual(["/cached.png"]);
  expect(skipped).toEqual(["15"]);
});
