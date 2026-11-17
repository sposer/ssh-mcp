SSH_MCP_ACTION=$1
SSH_MCP_INSTANCE=$2
SSH_MCP_ROOT=$3
SSH_MCP_OWNER=$4
SSH_MCP_GENERATION=$5
SSH_MCP_TASK=$6
SSH_MCP_COMMAND=$7
SSH_MCP_MODE=$8
SSH_MCP_INPUT_LENGTH=$9
shift 9
SSH_MCP_OUT_OFFSET=$1
SSH_MCP_ERR_OFFSET=$2
SSH_MCP_AGE=$3
SSH_MCP_RUNNER=$4

ssh_mcp_emit() { printf 'SSH_MCP %s\n' "$1"; }
ssh_mcp_error() { ssh_mcp_emit "{\"phase\":\"error\",\"message\":\"$1\"}"; exit 0; }
ssh_mcp_missing() { ssh_mcp_emit '{"phase":"missing"}'; exit 0; }

ssh_mcp_active() {
  ssh_mcp_alive "$1/su.claim" && return 0
  ssh_mcp_alive "$1/terminal.pid" && return 0
  for ssh_mcp_candidate in "$1"/*/claim "$1"/*/process; do
    ssh_mcp_alive "$ssh_mcp_candidate" && return 0
  done
  return 1
}

ssh_mcp_gc() {
  [ "$SSH_MCP_AGE" -gt 0 ] || return 0
  for ssh_mcp_old in "$SSH_MCP_ROOT"/* "$SSH_MCP_ROOT"/.gc-*; do
    [ "$(cat "$ssh_mcp_old/protocol" 2>/dev/null)" = ssh-mcp/1 ] || continue
    [ "$ssh_mcp_old" != "$SSH_MCP_OWNER" ] || continue
    (
      exec 8>"$ssh_mcp_old/control.lock" || exit 0
      flock -n 8 || exit 0
      ssh_mcp_old_age=$(cat "$ssh_mcp_old/age" 2>/dev/null) || exit 0
      [ "$ssh_mcp_old_age" -gt 0 ] || exit 0
      ssh_mcp_then=$(stat -c %Y "$ssh_mcp_old/lease" 2>/dev/null || date +%s)
      [ $(($(date +%s) - ssh_mcp_then)) -ge "$ssh_mcp_old_age" ] || exit 0
      ssh_mcp_active "$ssh_mcp_old" && exit 0
      ssh_mcp_trash="$SSH_MCP_ROOT/.gc-$(basename "$ssh_mcp_old")-$$"
      mv "$ssh_mcp_old" "$ssh_mcp_trash" 2>/dev/null && rm -rf "$ssh_mcp_trash"
    )
  done
}

if [ "$SSH_MCP_ACTION" = init ]; then
  for ssh_mcp_tool in flock setsid nohup base64 tail head stat; do
    command -v "$ssh_mcp_tool" >/dev/null 2>&1 || ssh_mcp_error "Remote Linux requires $ssh_mcp_tool"
  done
  case "$SSH_MCP_ROOT" in '') SSH_MCP_ROOT="$HOME/.local/ssh-mcp/tasks";; '~/'*) SSH_MCP_ROOT="$HOME/${SSH_MCP_ROOT#\~/}";; esac
  mkdir -p "$SSH_MCP_ROOT" || ssh_mcp_error 'Cannot create remote task directory'
  SSH_MCP_ROOT=$(cd "$SSH_MCP_ROOT" && pwd -P) || exit 1
  SSH_MCP_OWNER="$SSH_MCP_ROOT/$SSH_MCP_INSTANCE"
  mkdir -p "$SSH_MCP_OWNER" || exit 1
  if [ ! -f "$SSH_MCP_OWNER/generation" ]; then
    printf '%s:%s\n' "$(cat /proc/sys/kernel/random/boot_id)" "$(cat /proc/sys/kernel/random/uuid)" > "$SSH_MCP_OWNER/.generation.$$" || exit 1
    ln "$SSH_MCP_OWNER/.generation.$$" "$SSH_MCP_OWNER/generation" 2>/dev/null
    rm -f "$SSH_MCP_OWNER/.generation.$$"
  fi
  SSH_MCP_GENERATION=$(cat "$SSH_MCP_OWNER/generation") || exit 1
fi

[ -d "$SSH_MCP_OWNER" ] || ssh_mcp_missing
exec 9>"$SSH_MCP_OWNER/control.lock" || ssh_mcp_missing
flock 9 || exit 1
ssh_mcp_generation_matches || ssh_mcp_missing
SSH_MCP_ROOT=${SSH_MCP_OWNER%/*}
touch "$SSH_MCP_OWNER/lease"
SSH_MCP_JOB="$SSH_MCP_OWNER/$SSH_MCP_TASK"

case "$SSH_MCP_ACTION" in
  init)
    printf 'ssh-mcp/1\n' > "$SSH_MCP_OWNER/protocol"
    id -u > "$SSH_MCP_OWNER/uid"
    printf '%s\n' "$SSH_MCP_AGE" > "$SSH_MCP_OWNER/age"
    printf '%s' "$SSH_MCP_RUNNER" > "$SSH_MCP_OWNER/runner.$$" && mv "$SSH_MCP_OWNER/runner.$$" "$SSH_MCP_OWNER/runner"
    ssh_mcp_gc
    ssh_mcp_emit "{\"phase\":\"ready\",\"directory\":\"$(printf '%s' "$SSH_MCP_OWNER" | base64 | tr -d '\n')\",\"generation\":\"$SSH_MCP_GENERATION\"}"
    ;;
  heartbeat)
    if ssh_mcp_boot_matches; then ssh_mcp_emit '{"phase":"ready"}'; else ssh_mcp_emit '{"phase":"unknown"}'; fi
    ;;
  start)
    ssh_mcp_finished "$SSH_MCP_TASK" && { ssh_mcp_emit '{"phase":"cleaned"}'; exit 0; }
    ssh_mcp_boot_matches || { ssh_mcp_emit '{"phase":"unknown"}'; exit 0; }
    [ -f "$SSH_MCP_JOB/claim" ] && { ssh_mcp_emit '{"phase":"running"}'; exit 0; }
    SSH_MCP_INPUT=$(base64 | tr -d '\n')
    [ "$(printf '%s' "$SSH_MCP_INPUT" | base64 -d | wc -c | tr -d ' ')" -eq "$SSH_MCP_INPUT_LENGTH" ] || { ssh_mcp_emit '{"phase":"input-needed"}'; exit 0; }
    mkdir -p "$SSH_MCP_JOB" || ssh_mcp_missing
    touch "$SSH_MCP_JOB/stdout" "$SSH_MCP_JOB/stderr"
    printf '%s' "$SSH_MCP_COMMAND" > "$SSH_MCP_JOB/command.$$" && mv "$SSH_MCP_JOB/command.$$" "$SSH_MCP_JOB/command"
    if [ "$SSH_MCP_MODE" = su ]; then
      : > "$SSH_MCP_JOB/su"
    else
      # All inherited SSH and lock descriptors are closed. Only the in-memory input pipe reaches the detached worker.
      trap '' HUP
      (printf '%s' "$SSH_MCP_INPUT" | base64 -d | nohup setsid sh "$SSH_MCP_OWNER/runner" "$SSH_MCP_OWNER" "$SSH_MCP_GENERATION" exec "$SSH_MCP_TASK" "$SSH_MCP_AGE") </dev/null >/dev/null 2>&1 9>&- &
    fi
    ssh_mcp_emit '{"phase":"queued"}'
    ;;
  query)
    ssh_mcp_finished "$SSH_MCP_TASK" && { ssh_mcp_emit '{"phase":"cleaned"}'; exit 0; }
    [ -d "$SSH_MCP_JOB" ] || ssh_mcp_missing
    SSH_MCP_PHASE=queued
    SSH_MCP_CODE=null
    if [ -f "$SSH_MCP_JOB/result" ]; then
      SSH_MCP_PHASE=finished
      SSH_MCP_CODE=$(cat "$SSH_MCP_JOB/result")
    elif ! ssh_mcp_boot_matches; then
      SSH_MCP_PHASE=unknown
    elif [ -f "$SSH_MCP_JOB/claim" ]; then
      if ssh_mcp_alive "$SSH_MCP_JOB/claim"; then
        SSH_MCP_PHASE=running
      elif [ -f "$SSH_MCP_JOB/result" ]; then
        # decision: recheck the atomic result after process exit; not return unknown because publication can occur between the first result check and the liveness check.
        SSH_MCP_PHASE=finished
        SSH_MCP_CODE=$(cat "$SSH_MCP_JOB/result")
      else
        SSH_MCP_PHASE=unknown
      fi
    fi
    ssh_mcp_emit "{\"phase\":\"$SSH_MCP_PHASE\",\"code\":$SSH_MCP_CODE,\"stdoutSize\":$(ssh_mcp_size "$SSH_MCP_JOB/stdout"),\"stderrSize\":$(ssh_mcp_size "$SSH_MCP_JOB/stderr"),\"stdout\":\"$(ssh_mcp_chunk "$SSH_MCP_JOB/stdout" "$SSH_MCP_OUT_OFFSET")\",\"stderr\":\"$(ssh_mcp_chunk "$SSH_MCP_JOB/stderr" "$SSH_MCP_ERR_OFFSET")\"}"
    ;;
  clean)
    # decision: keep only task IDs until instance disposal; not erase the receipt with output because a delayed start can otherwise recreate a retired task.
    if [ -f "$SSH_MCP_JOB/result" ] || [ ! -d "$SSH_MCP_JOB" ]; then
      ssh_mcp_finished "$SSH_MCP_TASK" || printf '%s\n' "$SSH_MCP_TASK" >> "$SSH_MCP_OWNER/receipts"
    fi
    ssh_mcp_finished "$SSH_MCP_TASK" || { ssh_mcp_emit '{"phase":"retained"}'; exit 0; }
    rm -rf "$SSH_MCP_JOB"
    ssh_mcp_gc
    ssh_mcp_emit '{"phase":"cleaned"}'
    ;;
  stop)
    : > "$SSH_MCP_OWNER/stopped"
    if ! ssh_mcp_active "$SSH_MCP_OWNER"; then
      SSH_MCP_TRASH="$SSH_MCP_ROOT/.gc-$SSH_MCP_INSTANCE-$$"
      mv "$SSH_MCP_OWNER" "$SSH_MCP_TRASH" && rm -rf "$SSH_MCP_TRASH"
    fi
    ssh_mcp_emit '{"phase":"stopped"}'
    ;;
  su)
    ssh_mcp_boot_matches || { ssh_mcp_emit '{"phase":"unknown"}'; exit 0; }
    command -v script >/dev/null 2>&1 || ssh_mcp_error 'Persistent su requires util-linux script'
    [ -f "$SSH_MCP_OWNER/su.ready" ] && ssh_mcp_alive "$SSH_MCP_OWNER/su.claim" && { ssh_mcp_emit '{"phase":"elevated"}'; exit 0; }
    ssh_mcp_alive "$SSH_MCP_OWNER/su.claim" && { ssh_mcp_emit '{"phase":"queued"}'; exit 0; }
    rm -f "$SSH_MCP_OWNER/su.claim" "$SSH_MCP_OWNER/su.ready"
    stty -echo 2>/dev/null
    # decision: inherit ignored HUP before forking; not rely on nohup alone because SSH PTY closure can signal the child before nohup starts.
    SSH_MCP_LAUNCH="trap '' HUP; nohup setsid sh $(ssh_mcp_quote "$SSH_MCP_OWNER/runner") $(ssh_mcp_quote "$SSH_MCP_OWNER") $(ssh_mcp_quote "$SSH_MCP_GENERATION") session '' '$SSH_MCP_AGE' </dev/null >/dev/null 2>&1 9>&- &"
    su - -c "$SSH_MCP_LAUNCH" || ssh_mcp_error 'su authentication failed'
    ssh_mcp_emit '{"phase":"queued"}'
    ;;
esac
