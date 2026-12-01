import { homedir } from "node:os";
import { join } from "node:path";
import type { BridgeFrame, HentOutcome, ImportNote } from "../../agent/src/protocol";
import { backoffMs } from "./core";
import { deliverOutcome, HentAdapterError, HentCursor, journalEvent, record, startCursor, workerMessage } from "./hent-inbox";
import type { HentCommand, JournalEvent } from "./hent-inbox";

const log = (event: string, fields: Record<string, string | number | boolean>) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new HentAdapterError(`${name} is not set`);
  return value;
}

async function optionalFile(path: string): Promise<string> {
  const file = Bun.file(path);
  return await file.exists() ? file.text() : "";
}

function frameOutcome(f: Record<string, unknown>, event: JournalEvent): HentOutcome | undefined {
  if (f.replyTo !== event.messageId || f.chatId !== event.channelId) return;
  const target = { replyTo: event.messageId, chatId: event.channelId };
  if (f.type === "skip") return { type: "skip", ...target };
  if (f.type === "reply" && typeof f.text === "string" && f.text.trim()) {
    return { type: "reply", ...target, text: f.text, ...(typeof f.affect === "string" ? { affect: f.affect } : {}) };
  }
}

function socketExchange<T>(ws: WebSocket, request: BridgeFrame, select: (f: Record<string, unknown>) => T | undefined, ms = 15_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (error: HentAdapterError) => { cleanup(); reject(error); };
    const closed = () => stop(new HentAdapterError("Worker socket closed"));
    const arrived = (event: MessageEvent) => {
      try {
        const match = select(record(JSON.parse(String(event.data))));
        if (match !== undefined) { cleanup(); resolve(match); }
      } catch {
        stop(new HentAdapterError("invalid Worker response"));
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", arrived);
      ws.removeEventListener("close", closed);
    };
    const timer = setTimeout(() => stop(new HentAdapterError("Worker response timed out")), ms);
    ws.addEventListener("message", arrived);
    ws.addEventListener("close", closed);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(request));
    else closed();
  });
}

async function main(): Promise<void> {
  const [flag, value, extra] = process.argv.slice(2);
  const start = startCursor(flag === "--start-cursor" && extra === undefined ? value : undefined);
  const channel = required("HENT_CHANNEL_ID");
  if (!/^\d{17,20}$/.test(channel)) throw new HentAdapterError("HENT_CHANNEL_ID must be one Discord channel ID");
  const worker = new URL(required("AGENT_WS_URL"));
  if (worker.protocol !== "wss:") throw new HentAdapterError("AGENT_WS_URL must use wss");
  worker.pathname = "/agents/talk-pi/hent";
  worker.search = "";
  worker.hash = "";
  const token = required("BRIDGE_TOKEN");
  const home = process.env.HENT_HOME ?? join(homedir(), ".hent");
  const refs = process.env.HENT_REFERENCES ?? join(homedir(), ".agents/skills/hent-mode/references");
  const [identity, conversation, affect, rules, secret] = await Promise.all([
    Bun.file(join(refs, "persona.md")).text(), Bun.file(join(refs, "conversation.md")).text(),
    Bun.file(join(refs, "affect.md")).text(), optionalFile(join(home, "channel-rules", `${channel}.md`)),
    Bun.file(join(home, "bridge.secret")).text(),
  ]);
  const voice = identity.match(/^## IDENTITY\.md \(workspace\)\n[^]*?(?=^## Not copied)/m)?.[0] ?? identity;
  const persona = [voice, conversation, affect].join("\n\n");
  const port = process.env.HENT_BRIDGE_PORT ?? "8789";
  if (!/^\d{1,5}$/.test(port)) throw new HentAdapterError("invalid HENT_BRIDGE_PORT");
  const bridge = `http://127.0.0.1:${port}`;
  const request = async (path: string): Promise<unknown> => {
    const response = await fetch(`${bridge}${path}`, {
      headers: { authorization: `Bearer ${secret.trim()}` }, signal: AbortSignal.timeout(32_000),
    });
    if (!response.ok) throw new HentAdapterError(`Hent bridge HTTP ${response.status}`);
    return response.json();
  };
  const { lastSeq } = record(await request("/v1/health"));
  if (typeof lastSeq !== "number" || start > lastSeq) throw new HentAdapterError("start cursor is ahead of the bridge journal");
  const cursor = new HentCursor(channel, start);
  const command: HentCommand = async ([subcommand, ...args]) => {
    if (!subcommand) throw new HentAdapterError("missing Hent subcommand");
    const child = Bun.spawn([process.execPath, process.env.HENT_CLI ?? join(homedir(), ".bun/bin/hent"), subcommand, ...args], {
      env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 95_000,
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0) throw new HentAdapterError(`hent ${subcommand} exit ${code}`);
    return output.trim();
  };

  let historyFetched = false;
  const importedAuthors = new Set<string>();
  for (let attempt = 0;;) {
    const ws = new WebSocket(worker, { headers: { authorization: `Bearer ${token}` } });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new HentAdapterError("Worker connection timed out")), 15_000);
        ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
        ws.addEventListener("close", () => { clearTimeout(timer); reject(new HentAdapterError("Worker connection closed")); }, { once: true });
      });
      await socketExchange(ws, { type: "configure_hent", chatId: channel, persona, rules }, (f) => f.type === "hent_configured" && f.chatId === channel ? true : undefined);
      log("hent_connected", { channel, cursor: cursor.ack });
      while (ws.readyState === WebSocket.OPEN) {
        const q = new URLSearchParams({ consumer: `talk-pi-hent-${channel}`, ack: String(cursor.ack), wait: "25" });
        await cursor.consume(await request(`/v1/inbox?${q}`), async (event) => {
          const history = historyFetched ? [] : (await command(["history", "--channel", channel, "--limit", "30"])).split("\n")
            .filter(Boolean).map((line) => journalEvent(JSON.parse(line)));
          if (!importedAuthors.has(event.authorId)) {
            const person = /^\d{17,20}$/.test(event.authorId) ? await optionalFile(join(home, "memory", "people", `${event.authorId}.md`)) : "";
            const room = await optionalFile(join(home, "memory", "channels", `${channel}.md`));
            const notes: ImportNote[] = [];
            if (person.trim()) notes.push({ path: `people/${event.authorId}/hent-export.md`, description: "Imported Hent relationship notes", source: "inferred", body: person });
            if (room.trim()) notes.push({ path: `chats/${channel}/hent-export.md`, description: "Imported Hent channel summary", source: "inferred", body: room });
            if (notes.length) {
              await socketExchange(ws, { type: "import_notes", notes }, (f) => {
                if (f.type !== "imported") return;
                if (!Array.isArray(f.errors) || f.errors.length) throw new HentAdapterError("Worker rejected exported notes");
                return true;
              });
            }
            importedAuthors.add(event.authorId);
          }
          const outcome = await socketExchange(ws, workerMessage(event, history), (f) => frameOutcome(f, event), 20 * 60_000);
          await deliverOutcome(outcome, command, log);
          await socketExchange(ws, { type: "delivered", messageId: event.messageId },
            (f) => f.type === "delivery_confirmed" && f.messageId === event.messageId ? true : undefined);
          historyFetched = true;
          log("hent_delivered", { messageId: event.messageId, outcome: outcome.type });
        });
        attempt = 0;
      }
    } catch (err) {
      log("hent_adapter_retry", { cursor: cursor.ack, reason: err instanceof HentAdapterError ? err.message : err instanceof Error ? err.name : "unknown" });
    } finally {
      ws.close();
    }
    await Bun.sleep(backoffMs(attempt++));
  }
}

await main().catch((err: unknown) => {
  console.error(err instanceof HentAdapterError ? err.message : `Hent adapter startup failed: ${err instanceof Error ? err.name : "unknown"}`);
  process.exitCode = 1;
});
