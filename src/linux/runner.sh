SSH_MCP_OWNER=$1
SSH_MCP_GENERATION=$2
SSH_MCP_MODE=$3
SSH_MCP_TASK=$4
SSH_MCP_AGE=$5

case "$SSH_MCP_MODE" in
  exec|session)
    if [ "$SSH_MCP_MODE" = exec ]; then SSH_MCP_CLAIM="$SSH_MCP_OWNER/$SSH_MCP_TASK/claim"; else SSH_MCP_CLAIM="$SSH_MCP_OWNER/su.claim"; fi
    ssh_mcp_claim "$SSH_MCP_CLAIM" || exit 0
    ssh_mcp_generation_matches && ssh_mcp_boot_matches || exit 0
    [ "$SSH_MCP_MODE" != exec ] || ! ssh_mcp_finished "$SSH_MCP_TASK" || exit 0
    # decision: use an authorized system scope or already-lingering user scope; not a non-lingering user scope because its manager terminates at the last logout.
    # Native detach without such a manager remains subject to logout cleanup; revisit when another independent supervisor becomes a supported host requirement.
    ssh_mcp_supervisor
    if [ -n "$SSH_MCP_SCOPE_MANAGER" ]; then
      exec systemd-run "$SSH_MCP_SCOPE_MANAGER" --scope --no-ask-password $SSH_MCP_SCOPE_OPTIONS sh "$SSH_MCP_OWNER/runner" "$SSH_MCP_OWNER" "$SSH_MCP_GENERATION" "owned-$SSH_MCP_MODE" "$SSH_MCP_TASK" "$SSH_MCP_AGE"
    fi
    ;;
esac
SSH_MCP_MODE=${SSH_MCP_MODE#owned-}

if [ "$SSH_MCP_MODE" = child ]; then
  SSH_MCP_JOB="$SSH_MCP_OWNER/$SSH_MCP_TASK"
  ssh_mcp_claim "$SSH_MCP_JOB/process" || exit 0
  ssh_mcp_generation_matches && ssh_mcp_boot_matches || exit 0
  ssh_mcp_finished "$SSH_MCP_TASK" && exit 0
  exec "${SHELL:-/bin/sh}" -c "$(cat "$SSH_MCP_JOB/command")"
fi

if [ "$SSH_MCP_MODE" = exec ]; then
  SSH_MCP_JOB="$SSH_MCP_OWNER/$SSH_MCP_TASK"
  ssh_mcp_generation_matches && ssh_mcp_boot_matches || exit 0
  ssh_mcp_finished "$SSH_MCP_TASK" && exit 0
  # decision: duplicate stdin to a distinct descriptor before backgrounding; not use <&0 because BusyBox ash still replaces fd 0 with /dev/null for an asynchronous command.
  exec 3<&0
  sh "$SSH_MCP_OWNER/runner" "$SSH_MCP_OWNER" "$SSH_MCP_GENERATION" child "$SSH_MCP_TASK" "$SSH_MCP_AGE" <&3 3<&- > "$SSH_MCP_JOB/stdout" 2> "$SSH_MCP_JOB/stderr" &
  SSH_MCP_CHILD=$!
  exec 3<&-
  wait "$SSH_MCP_CHILD"
  SSH_MCP_CODE=$?
  ssh_mcp_result "$SSH_MCP_JOB" "$SSH_MCP_CODE"
  exit 0
fi

ssh_mcp_generation_matches && ssh_mcp_boot_matches || exit 0
rm -f "$SSH_MCP_OWNER/input" "$SSH_MCP_OWNER/terminal" "$SSH_MCP_OWNER/su.ready"
mkfifo "$SSH_MCP_OWNER/input" || exit 1
ssh_mcp_owner_file "$SSH_MCP_OWNER/input"
exec 3<>"$SSH_MCP_OWNER/input"
# decision: keep the existing interactive PTY contract with util-linux script; not source commands in a noninteractive loop because that changes tty and shell-option behavior.
script -q -f -e -c "${SHELL:-/bin/sh} -i" /dev/null <&3 >> "$SSH_MCP_OWNER/terminal" 2>&1 &
SSH_MCP_TERMINAL_PID=$!
printf '%s %s\n' "$SSH_MCP_TERMINAL_PID" "$(ssh_mcp_identity "$SSH_MCP_TERMINAL_PID")" > "$SSH_MCP_OWNER/terminal.pid"
ssh_mcp_owner_file "$SSH_MCP_OWNER/terminal.pid"
trap 'kill "$SSH_MCP_TERMINAL_PID" 2>/dev/null; wait "$SSH_MCP_TERMINAL_PID" 2>/dev/null; rm -f "$SSH_MCP_OWNER/su.ready"' EXIT
printf "stty -echo rows 24 cols 80; PS1=''; PROMPT_COMMAND=''; HISTFILE=/dev/null; export HISTFILE; printf '\\n__SSH_MCP_READY__\\n'\n" >&3
while ! grep -q '^__SSH_MCP_READY__' "$SSH_MCP_OWNER/terminal" 2>/dev/null; do
  ssh_mcp_alive "$SSH_MCP_OWNER/terminal.pid" || exit 1
  sleep 0.1
done
: > "$SSH_MCP_OWNER/terminal"
: > "$SSH_MCP_OWNER/su.ready"

ssh_mcp_frame() {
  LC_ALL=C awk -v marker="$1" -v base="$2" -v after="$3" '
    { original = length($0) + 1; line = $0; sub(/\r$/, "", line);
      if (index(line, marker) == 1) { print base + (after ? original : 0), substr(line, length(marker) + 1); exit }
      base += original
    }'
}

while ssh_mcp_generation_matches && [ ! -f "$SSH_MCP_OWNER/stopped" ]; do
  SSH_MCP_NOW=$(date +%s)
  SSH_MCP_LAST=$(stat -c %Y "$SSH_MCP_OWNER/lease" 2>/dev/null || printf '0')
  [ "$SSH_MCP_AGE" -eq 0 ] || [ $((SSH_MCP_NOW - SSH_MCP_LAST)) -lt "$SSH_MCP_AGE" ] || exit 0
  SSH_MCP_INTERVAL=1
  for SSH_MCP_JOB in "$SSH_MCP_OWNER"/*/command; do
    [ -f "$SSH_MCP_JOB" ] || continue
    SSH_MCP_JOB=${SSH_MCP_JOB%/command}
    [ -f "$SSH_MCP_JOB/su" ] || continue
    SSH_MCP_TASK=${SSH_MCP_JOB##*/}
    [ -f "$SSH_MCP_JOB/claim" ] && continue
    ssh_mcp_finished "$SSH_MCP_TASK" && continue
    ssh_mcp_claim "$SSH_MCP_JOB/claim" || continue
    SSH_MCP_INTERVAL=0.1
    : > "$SSH_MCP_JOB/stdout"
    : > "$SSH_MCP_JOB/stderr"
    : > "$SSH_MCP_OWNER/terminal"
    SSH_MCP_CAT=$(ssh_mcp_quote "$(command -v cat)")
    SSH_MCP_SOURCE=$(ssh_mcp_quote "$SSH_MCP_JOB/command")
    printf "command printf '\\n__SSH_MCP_BEGIN_%s__\\n'; eval \"\$(%s %s)\"; command printf '\\n__SSH_MCP_END_%s__%%s\\n' \"\$?\"\n" "$SSH_MCP_TASK" "$SSH_MCP_CAT" "$SSH_MCP_SOURCE" "$SSH_MCP_TASK" >&3
    SSH_MCP_END=''
    SSH_MCP_HAS_END=1
    while [ -z "$SSH_MCP_END" ]; do
      SSH_MCP_TOTAL=$(ssh_mcp_size "$SSH_MCP_OWNER/terminal")
      SSH_MCP_BASE=$((SSH_MCP_TOTAL > 65536 ? SSH_MCP_TOTAL - 65536 : 0))
      SSH_MCP_END=$(tail -c 65536 "$SSH_MCP_OWNER/terminal" | ssh_mcp_frame "__SSH_MCP_END_${SSH_MCP_TASK}__" "$SSH_MCP_BASE" 0)
      if ! ssh_mcp_alive "$SSH_MCP_OWNER/terminal.pid"; then
        wait "$SSH_MCP_TERMINAL_PID"
        SSH_MCP_CODE=$?
        SSH_MCP_END="$SSH_MCP_TOTAL $SSH_MCP_CODE"
        SSH_MCP_HAS_END=0
        break
      fi
      [ -n "$SSH_MCP_END" ] || sleep 0.1
    done
    # decision: read BEGIN after observing END; not before polling END because both markers can arrive between the two reads.
    SSH_MCP_BEGIN=$(head -c 65536 "$SSH_MCP_OWNER/terminal" | ssh_mcp_frame "__SSH_MCP_BEGIN_${SSH_MCP_TASK}__" 0 1)
    if [ -n "$SSH_MCP_BEGIN" ]; then
      set -- $SSH_MCP_BEGIN
      SSH_MCP_OFFSET=$1
      set -- $SSH_MCP_END
      SSH_MCP_LIMIT=$1
      SSH_MCP_CODE=$2
      if [ "$SSH_MCP_HAS_END" = 1 ]; then
        SSH_MCP_SEPARATOR=$(tail -c "+$((SSH_MCP_LIMIT - 1))" "$SSH_MCP_OWNER/terminal" | head -c 2 | base64 | tr -d '\n')
        case "$SSH_MCP_SEPARATOR" in DQo=) SSH_MCP_LIMIT=$((SSH_MCP_LIMIT - 2));; *) SSH_MCP_LIMIT=$((SSH_MCP_LIMIT - 1));; esac
      fi
      tail -c "+$((SSH_MCP_OFFSET + 1))" "$SSH_MCP_OWNER/terminal" | head -c "$((SSH_MCP_LIMIT - SSH_MCP_OFFSET))" > "$SSH_MCP_JOB/stdout"
      ssh_mcp_result "$SSH_MCP_JOB" "$SSH_MCP_CODE"
      : > "$SSH_MCP_OWNER/terminal"
    fi
    ssh_mcp_alive "$SSH_MCP_OWNER/terminal.pid" || exit 0
  done
  sleep "$SSH_MCP_INTERVAL"
done
