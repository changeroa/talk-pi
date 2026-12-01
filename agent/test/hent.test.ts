import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { HentInbox, hentOutcome } from "../src/hent";
import type { Sql } from "../src/mailbox";
import type { HentOutcome, InboundMessage } from "../src/protocol";

const message: InboundMessage = {
  type: "message", chatId: "room", messageId: "one", chatKind: "group", senderId: "person", senderName: "Person", text: "Hi", ts: 1,
};
const affect = "70,55,50,85,0,0,5,5,0,20,5,0,10,30,40,75,80,70,25,60,80,30,70,75|80";

test("a Hent outcome carries only reply text and a valid affect, or an explicit skip", () => {
  expect(hentOutcome(message, `<affect>${affect}</affect>\nHello`)).toEqual({
    type: "reply", replyTo: "one", chatId: "room", text: "Hello", affect,
  });
  expect(hentOutcome(message, `<affect>${affect.replace("|80", "|101")}</affect>\nHello`)).toEqual({
    type: "reply", replyTo: "one", chatId: "room", text: "Hello",
  });
  expect(hentOutcome(message, "<no-reply>")).toEqual({ type: "skip", replyTo: "one", chatId: "room" });
  expect(hentOutcome(message, " ")).toBeUndefined();
});

test("a restored inbox processes accepted work once and replays its completed outcome on duplicate", async () => {
  using db = new Database(":memory:");
  const sql: Sql = <T>(strings: TemplateStringsArray, ...values: (string | number | null)[]) =>
    db.query<T, (string | number | null)[]>(strings.join("?")).all(...values);
  expect(new HentInbox(sql).accept(message).status).toBe("accepted");
  const restored = new HentInbox(sql);
  expect(restored.accept(message).status).toBe("duplicate");
  const emitted: HentOutcome[] = [];
  const deps = {
    run: async ({ msg }: { msg: InboundMessage }) => hentOutcome(msg, "<no-reply>"),
    emit: (out: HentOutcome) => emitted.push(out),
    wake: async () => {},
  };
  await restored.drain(deps);
  await new HentInbox(sql).drain(deps);
  const skip: HentOutcome = { type: "skip", replyTo: "one", chatId: "room" };
  expect(emitted).toEqual([skip]);
  expect(new HentInbox(sql).outbox()).toEqual([skip]);
  expect(restored.delivered("unknown")).toBeFalse();
  expect(restored.delivered(message.messageId)).toBeTrue();
  expect(new HentInbox(sql).delivered(message.messageId)).toBeTrue();
  expect(restored.outbox()).toEqual([]);
  expect(restored.accept(message)).toEqual({ status: "duplicate", outcome: skip });
});

test("an unanswered turn remains pending and uses a new operation attempt after recovery", async () => {
  using db = new Database(":memory:");
  const sql: Sql = <T>(strings: TemplateStringsArray, ...values: (string | number | null)[]) =>
    db.query<T, (string | number | null)[]>(strings.join("?")).all(...values);
  const before = new HentInbox(sql);
  before.accept(message);
  const runs: number[] = [];
  const outcomes: HentOutcome[] = [];
  const deps = {
    run: async ({ msg, attempt }: { msg: InboundMessage; attempt: number }) => {
      runs.push(attempt);
      return attempt === 1 ? hentOutcome(msg, "Recovered") : undefined;
    },
    emit: (outcome: HentOutcome) => outcomes.push(outcome),
    wake: async () => {},
  };
  await before.drain(deps);
  expect(outcomes).toEqual([]);
  await new HentInbox(sql).drain(deps);
  expect(runs).toEqual([0, 1]);
  expect(outcomes).toEqual([{ type: "reply", replyTo: "one", chatId: "room", text: "Recovered" }]);
});
