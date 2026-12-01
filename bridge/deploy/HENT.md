# Hent adapter (macOS)

This adapter connects one Discord channel to `/agents/talk-pi/hent`. It never reads
the Discord token, registers a Codex session, or changes the Hent bridge. The original
Kakao bridge continues to connect to `main`.

## Lead-only handoff

1. Confirm the dedicated Nitro Codex wake is drained. Record `lastSeq` just before stopping
   only Nitro's Codex pane and confirm the value has not advanced after stopping it. Do not
   remove its channel override: an unavailable override does not fall back to the default
   brain. If the tail advanced, restart only the Nitro brain and repeat the drain/check.
2. Keep the resulting verified cursor. The bridge health endpoint is read-only:

   ```sh
   curl -fsS http://127.0.0.1:8789/v1/health | bun -e 'console.log((await Bun.stdin.json()).lastSeq)'
   ```

   Do not automatically use the current tail at startup or on restart: doing that could
   discard messages sent after the original handoff. Reuse the verified start cursor.
3. Start **one** of the foreground process or the launchd job. From `bridge/`:

   ```sh
   HENT_CHANNEL_ID=<nitro-channel-id> bun --env-file="$HOME/.config/talk-pi/bridge.env" \
     src/hent.ts --start-cursor "$VERIFIED_CURSOR"
   ```

   To create `~/Library/LaunchAgents/dev.iyen.talk-pi-hent.plist` without loading it:

   ```sh
   HENT_CHANNEL_ID=<nitro-channel-id> zsh deploy/install-hent.sh "$VERIFIED_CURSOR"
   ```

   `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.iyen.talk-pi-hent.plist"`
   starts it. To revert the handoff, stop/boot out the adapter before resuming Nitro's dedicated
   Codex brain so the two consumers cannot send concurrently.

The adapter long-polls `GET /v1/inbox` under `talk-pi-hent-<channel>`. The bridge's durable cursor
is monotone. It acknowledges journal events after delivery and the Worker's receipt confirmation
(or mechanical exclusion of other channels, edits, deletes, and bot-self events). The Worker persists pending events and terminal
outcomes; a duplicate can recover a terminal outcome after a disconnect. For an interrupted
Discord send, the CLI uses the same nonce and its normal retry/dedupe behavior. This recovery
is bounded by Hent's journal and send-ledger retention, not a cross-system atomic transaction.

On first contact the adapter fetches the Hent channel's history and imports available local
channel/person memory exports. It reads the Hent references plus that channel's optional
`channel-rules/<channelId>.md`. Use only the target channel's rule file. Main's model is unchanged;
this Hent instance uses `gpt-6.2-sol` at medium effort and the configured kibitzer model.

Native generation is not available on the Worker. If `hent media` recommends generation, the
adapter attaches the CLI's returned fallback `path`, or sends text only. It never uploads or
changes the fixed character reference.
