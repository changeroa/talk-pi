#!/bin/zsh
set -euo pipefail
umask 077
HERE="${0:A:h}"
export HENT_INSTALL_BRIDGE="${HERE:h}"
export HENT_INSTALL_CONF="${TALK_PI_CONFIG:-$HOME/.config/talk-pi}"
export HENT_INSTALL_BUN="${BUN_BIN:-$HOME/.bun/bin/bun}"
export HENT_INSTALL_CURSOR="${1:-}"
export HENT_INSTALL_CHANNEL="${HENT_CHANNEL_ID:-}"
TARGET="$HOME/Library/LaunchAgents/dev.iyen.talk-pi-hent.plist"

[[ $# = 1 && "$HENT_INSTALL_CURSOR" =~ '^(0|[1-9][0-9]{0,15})$' && "$HENT_INSTALL_CURSOR" -le 9007199254740991 &&
   "$HENT_INSTALL_CHANNEL" =~ '^[0-9]{17,20}$' ]] || {
  echo "usage: HENT_CHANNEL_ID=<channel> zsh install-hent.sh <verified-start-cursor>" >&2
  exit 2
}
[[ -x "$HENT_INSTALL_BUN" && -s "$HENT_INSTALL_CONF/bridge.env" ]] || {
  echo "missing bun or talk-pi bridge.env" >&2
  exit 1
}
[[ ! -e "$TARGET" ]] || { echo "refusing to overwrite $TARGET" >&2; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
TMP="$(mktemp "$HOME/Library/LaunchAgents/.talk-pi-hent.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
/usr/bin/perl -pe '
  sub xml { my $s = shift; $s =~ s/&/&amp;/g; $s =~ s/</&lt;/g; $s =~ s/>/&gt;/g; return $s; }
  s/__(BUN|CONF|BRIDGE|CURSOR|CHANNEL|HOME)__/xml($ENV{$1 eq "HOME" ? "HOME" : "HENT_INSTALL_$1"})/ge;
' "$HERE/hent.plist.template" > "$TMP"
/usr/bin/plutil -lint "$TMP"
/bin/ln "$TMP" "$TARGET"
printf '%s\n' "Installed (not loaded): $TARGET"
