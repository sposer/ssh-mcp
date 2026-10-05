ssh_mcp_identity() {
  ssh_mcp_stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  ssh_mcp_stat=${ssh_mcp_stat##*) }
  case "$ssh_mcp_stat" in Z\ *|X\ *) return 2;; esac
  set -- $ssh_mcp_stat
  shift 19
  printf '%s %s\n' "$1" "$(cat /proc/sys/kernel/random/boot_id)"
}

ssh_mcp_alive() {
  [ -r "$1" ] || return 1
  read -r ssh_mcp_pid ssh_mcp_birth ssh_mcp_boot < "$1"
  [ -d "/proc/$ssh_mcp_pid" ] || return 1
  ssh_mcp_current=$(ssh_mcp_identity "$ssh_mcp_pid") || { [ "$?" -ne 2 ] && return 0; return 1; }
  [ "$ssh_mcp_current" = "$ssh_mcp_birth $ssh_mcp_boot" ]
}

ssh_mcp_owner_file() {
  if [ "$(id -u)" = 0 ] && [ -f "$SSH_MCP_OWNER/uid" ]; then
    chown "$(cat "$SSH_MCP_OWNER/uid")" "$1" || return 1
  fi
}

ssh_mcp_claim() {
  printf '%s %s\n' "$$" "$(ssh_mcp_identity $$)" > "$1.claim.$$" || return 1
  ssh_mcp_owner_file "$1.claim.$$" || return 1
  # decision: publish a complete claim with an exclusive hard link; not rename because rename can replace another live worker's claim.
  ln "$1.claim.$$" "$1" 2>/dev/null
  ssh_mcp_claim_status=$?
  rm -f "$1.claim.$$"
  return "$ssh_mcp_claim_status"
}

ssh_mcp_finished() {
  [ -f "$SSH_MCP_OWNER/receipts" ] && grep -Fqx "$1" "$SSH_MCP_OWNER/receipts"
}

ssh_mcp_generation_matches() {
  [ "$(cat "$SSH_MCP_OWNER/generation" 2>/dev/null)" = "$SSH_MCP_GENERATION" ]
}

ssh_mcp_boot_matches() {
  [ "${SSH_MCP_GENERATION%%:*}" = "$(cat /proc/sys/kernel/random/boot_id)" ]
}

ssh_mcp_result() {
  printf '%s\n' "$2" > "$1/result.$$" && ssh_mcp_owner_file "$1/result.$$" && mv "$1/result.$$" "$1/result"
}

ssh_mcp_size() {
  if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; else printf '0'; fi
}

ssh_mcp_chunk() {
  [ -f "$1" ] || return 0
  tail -c "+$(($2 + 1))" "$1" 2>/dev/null | head -c 65536 | base64 | tr -d '\n'
}

ssh_mcp_quote() {
  printf "'"
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
  printf "'"
}

ssh_mcp_supervisor() {
  SSH_MCP_SCOPE_MANAGER=''
  command -v systemd-run >/dev/null 2>&1 || return 0
  ssh_mcp_help=$(systemd-run --help 2>/dev/null)
  SSH_MCP_SCOPE_OPTIONS=''
  case "$ssh_mcp_help" in *--collect*) SSH_MCP_SCOPE_OPTIONS='--collect';; esac
  # Scope argv was literal before systemd 254; newer versions need expansion explicitly disabled.
  case "$ssh_mcp_help" in *--expand-environment=*) SSH_MCP_SCOPE_OPTIONS="$SSH_MCP_SCOPE_OPTIONS --expand-environment=no";; esac
  if systemd-run --system --scope --no-ask-password $SSH_MCP_SCOPE_OPTIONS /bin/true </dev/null >/dev/null 2>&1; then
    SSH_MCP_SCOPE_MANAGER=--system
  elif command -v loginctl >/dev/null 2>&1 && [ "$(loginctl show-user "$(id -u)" -p Linger 2>/dev/null)" = Linger=yes ] &&
       systemd-run --user --scope --no-ask-password $SSH_MCP_SCOPE_OPTIONS /bin/true </dev/null >/dev/null 2>&1; then
    SSH_MCP_SCOPE_MANAGER=--user
  else
    SSH_MCP_SCOPE_MANAGER=''
  fi
}
