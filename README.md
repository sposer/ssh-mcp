# SSH MCP Server

[![NPM Version](https://img.shields.io/npm/v/ssh-mcp)](https://www.npmjs.com/package/ssh-mcp)
[![Downloads](https://img.shields.io/npm/dm/ssh-mcp)](https://www.npmjs.com/package/ssh-mcp)
[![License](https://img.shields.io/github/license/tufantunc/ssh-mcp)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/tufantunc/ssh-mcp?style=social)](https://github.com/tufantunc/ssh-mcp/stargazers)
[![GitHub Forks](https://img.shields.io/github/forks/tufantunc/ssh-mcp?style=social)](https://github.com/tufantunc/ssh-mcp/forks)
[![Build Status](https://github.com/tufantunc/ssh-mcp/actions/workflows/publish.yml/badge.svg)](https://github.com/tufantunc/ssh-mcp/actions)
[![GitHub issues](https://img.shields.io/github/issues/tufantunc/ssh-mcp)](https://github.com/tufantunc/ssh-mcp/issues)

[![Trust Score](https://archestra.ai/mcp-catalog/api/badge/quality/tufantunc/ssh-mcp)](https://archestra.ai/mcp-catalog/tufantunc__ssh-mcp)

**SSH MCP Server** is a local Model Context Protocol (MCP) server that exposes SSH control for Linux and Windows systems, enabling LLMs and other MCP clients to execute shell commands securely via SSH.

## Contents

- [Quick Start](#quick-start)
- [Features](#features)
- [Installation](#installation)
- [Client Setup](#client-setup)
- [Recovery and Remote State](#recovery-and-remote-state)
- [Testing](#testing)
- [Disclaimer](#disclaimer)
- [Support](#support)

## Quick Start

- [Install](#installation) SSH MCP Server
- [Configure](#configuration) SSH MCP Server
- [Set up](#client-setup) your MCP Client (e.g. Claude Desktop, Cursor, etc)
- Execute remote shell commands on your Linux or Windows server via natural language

## Features

- MCP-compliant server exposing SSH capabilities
- Execute shell commands on remote Linux and Windows systems
- Secure authentication via password or SSH key
- Built and executed with Bun, TypeScript, and the official MCP SDK
- Unlimited recovery of transient SSH transport failures with capped retry backoff
- Resume the same remote task after reconnecting, without replaying an uncertain command
- Configurable connected execution deadlines and automatic task-file cleanup

### Tools

- `exec`: Execute a shell command on the remote server
  - **Parameters:**
    - `command` (required): Shell command to execute on the remote SSH server
    - `description` (optional): Optional description of what this command will do (appended as a comment)

- `sudo-exec`: Execute a shell command with sudo elevation
  - **Parameters:**
    - `command` (required): Shell command to execute as root using sudo
    - `description` (optional): Optional description of what this command will do (appended as a comment)
  - **Notes:**
    - Requires `sudoPassword` configuration for password-protected sudo
    - Can be disabled with `--disableSudo` or `SSH_MCP_DISABLE_SUDO=true`
    - For persistent root access, configure `suPassword` instead to establish a root shell
    - The tool is not registered when sudo support is disabled

Both tools use the startup timeout and maximum command length documented in [Client Setup](#client-setup). Set `--maxChars=none`, `--maxChars=0`, or `SSH_MCP_MAX_CHARS=none` to remove the default 1000-character command limit. Host shell limits still apply. A timeout or MCP cancellation stops waiting, not the remote command. See [Recovery and Remote State](#recovery-and-remote-state) for retry, cleanup and completion semantics.

## Installation

Bun 1.3 or newer is required for dependency management and execution.

1. **Clone the repository:**
   ```bash
   git clone https://github.com/tufantunc/ssh-mcp.git
   cd ssh-mcp
   ```
2. **Install dependencies:**
   ```bash
   bun install
   ```
3. **Run the server:**
   ```bash
   bun run start -- --host=example.com --user=automation --key=/path/to/private/key
   ```

## Client Setup

You can configure your IDE or LLM like Cursor, Windsurf, Claude Desktop to use this MCP Server.

Startup configuration can be provided through command-line arguments or environment variables.

| Setting | CLI argument | Environment variable | Default |
| --- | --- | --- | --- |
| Host | `--host` | `SSH_MCP_HOST` | Required |
| User | `--user` | `SSH_MCP_USER` | Required |
| Port | `--port` | `SSH_MCP_PORT` | `22` |
| Password | `--password` | `SSH_MCP_PASSWORD` | None |
| Private key path | `--key` | `SSH_MCP_KEY` | None |
| su password | `--suPassword` | `SSH_MCP_SU_PASSWORD` | None |
| sudo password | `--sudoPassword` | `SSH_MCP_SUDO_PASSWORD` | None |
| Command timeout | `--timeout` | `SSH_MCP_TIMEOUT` | `60000` |
| Maximum command length | `--maxChars` | `SSH_MCP_MAX_CHARS` | `1000` |
| Disable `sudo-exec` | `--disableSudo` | `SSH_MCP_DISABLE_SUDO` | `false` |
| Remote task root | `--stateDir` | `SSH_MCP_STATE_DIR` | `~/.local/state/ssh-mcp/tasks` |
| Orphan retention | `--cleanupAge` | `SSH_MCP_CLEANUP_AGE` | `86400000` |

Configuration is read once when the server starts. Explicit CLI settings take precedence over the corresponding environment variables. Password and private key form one authentication group: specifying either one on the CLI prevents inherited environment authentication from being mixed into that selection. Empty environment values are ignored. `SSH_MCP_DISABLE_SUDO` accepts `1`, `true`, `0`, or `false`.

Prefer environment injection for passwords. Password arguments can be exposed through process listings and shell history. Environment variables reduce that exposure, but they are not a secret store and remain plaintext if written directly into an MCP client configuration file.

The following configuration inherits `SSH_MCP_HOST`, `SSH_MCP_USER`, and the selected authentication variables from the environment of the MCP client process:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "bunx",
      "args": ["--bun", "ssh-mcp"]
    }
  }
}
```

Key-based configuration can also remain explicit without placing a password in process arguments:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "bunx",
      "args": [
        "--bun",
        "ssh-mcp",
        "--host=example.com",
        "--user=automation",
        "--key=/path/to/private/key"
      ]
    }
  }
}
```

### Claude Code

You can add this MCP server to Claude Code using the `claude mcp add` command. This is the recommended method for Claude Code.

**Environment-based Installation:**

Launch Claude Code with the required `SSH_MCP_*` variables in its environment, then register the server without credential arguments:

```bash
claude mcp add --transport stdio ssh-mcp -- bunx --bun ssh-mcp
```

**With SSH Key Authentication:**

```bash
claude mcp add --transport stdio ssh-mcp -- bunx --bun ssh-mcp --host=example.com --user=root --key=/path/to/private/key
```

**With Custom Timeout and No Character Limit:**

```bash
claude mcp add --transport stdio ssh-mcp -- bunx --bun ssh-mcp --host=example.com --user=root --key=/path/to/private/key --timeout=120000 --maxChars=none
```

For password, sudo, or su authentication, prefer `SSH_MCP_PASSWORD`, `SSH_MCP_SUDO_PASSWORD`, and `SSH_MCP_SU_PASSWORD` instead of command-line values.

**Installation Scopes:**

You can specify the scope when adding the server:

- **Local scope** (default): For personal use in the current project
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope local -- bunx --bun ssh-mcp
  ```

- **Project scope**: Share the server definition with your team. Do not place credentials in the shared `.mcp.json` file.
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope project -- bunx --bun ssh-mcp
  ```

- **User scope**: Available across all your projects
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope user -- bunx --bun ssh-mcp
  ```


**Verify Installation:**

After adding the server, restart Claude Code and ask Cascade to execute a command:
```
"Can you run 'ls -la' on the remote server?"
```

For more information about MCP in Claude Code, see the [official documentation](https://docs.claude.com/en/docs/claude-code/mcp).

## Recovery and Remote State

### Execution and retries

Transient failures such as `No response from server`, `ECONNRESET` and a lost SSH channel are retried without a count limit. Authentication failures and permanent name-resolution failures are returned instead. Completed commands return stdout unchanged and, when present, a separate text block labeled `stderr`. A nonzero exit adds the exit code and sets `isError`; stderr alone does not make a successful command fail. Output is not trimmed, deduplicated or summarized.

Each tool call gets an internal task ID within an MCP-instance UUID. Neither identifier is a tool argument or command-result field; callers do not manage recovery handles. SSH reconnects retain that identity. The remote worker atomically claims the task before starting the business command. If a submission response is lost, retrying that ID recovers its state and byte-offset output rather than starting the command again. Repeated user tool calls are separate tasks, even when their command text is identical.

`timeout` is in milliseconds. It limits connected control and polling time; failed transport attempts, retry backoff and connection recovery do not consume that budget. `0` disables the execution deadline. Initialization and su authentication precede the command deadline. The MCP client's own request deadline is independent and can still cancel its waiter. Cancellation and timeout leave a running command intact; while the MCP instance remains alive, it checks for completion and cleans the abandoned result without resubmitting it.

This is not a transaction over arbitrary shell side effects. After a host reboot, a worker crash or loss of its task records, an uncertain task is reported without replay. Inspect the remote effects before issuing a new tool call. Restarting the local MCP process creates a new instance and does not resume previous requests.

### Host footprint and cleanup

The task root is under the SSH account's home on both Linux and Windows. `stateDir` replaces that root and accepts an absolute path or `~/...`. Instances use separate UUID directories, with task directories beneath them; a new SSH connection does not invalidate another instance.

After complete result collection, the command and stdout/stderr files are deleted immediately, including results with nonzero exit status. Only task IDs remain in the instance's lightweight receipt ledger, preventing a delayed submission from recreating a collected task. Normal MCP shutdown removes an idle instance. An unavailable SSH connection defers cleanup without changing the collected command result.

Heartbeats protect live instances. Initialization and completed-task cleanup opportunistically collect other instances whose own lease has expired and whose recorded processes are no longer alive. A short-retention client does not shorten a peer's retention. `cleanupAge` is in milliseconds; its default is 24 hours and `0` disables orphan collection. Running or indeterminate processes are retained rather than deleted. No background host cleanup service is installed, so orphan collection needs a later ssh-mcp operation.

### Remote prerequisites

- Linux requires `/proc` and native shell tools including `flock`, `setsid`, `nohup`, `base64`, `tail`, `head` and `stat`. Persistent `suPassword` sessions additionally require util-linux `script`; they preserve an interactive PTY, current directory and exported shell variables across calls.
- On systemd hosts, the launcher uses a transient system scope when already authorized, or an already-lingering user scope. It preserves cwd, environment and stdin and never enables lingering or modifies logind settings. Without an available independent manager, native detached processes remain subject to the host's logout cleanup policy. If that policy terminates a worker, the completion record is uncertain and the command is not replayed.
- Windows requires Windows PowerShell 5.1 or newer, local CIM `Win32_Process.Create` access and native cross-session mutex support for the SSH account. An independent CIM monitor runs the configured OpenSSH default shell and retains output outside the SSH channel. No scheduled task, service, extra port or global shell setting is installed. Control data travels through stdin, avoiding cmd's 8191-character control-command limit; the business shell and process environment retain their own native limits.

## Testing

Run the Bun-native checks:

```sh
bun run typecheck
bun run build
bun test
```

Native Windows tests run on Windows. Linux file-protocol tests run locally on Linux or through an explicitly selected Docker container. Live SSH tests need `SSH_HOST`, `SSH_PORT`, `SSH_USER` and `SSH_PASSWORD`; tests that prepare su/sudo authentication run only with `SSH_MCP_TEST_CONTAINER` and modify only that disposable container. Do not point that variable at a production container.

To exercise the Linux integration path with a disposable LinuxServer OpenSSH container, prepare its native PTY utility and select it explicitly:

```sh
TEST_CONTAINER=ssh-mcp-test
TEST_PORT=2222
docker exec "$TEST_CONTAINER" apk add --no-cache util-linux-misc
SSH_MCP_TEST_CONTAINER="$TEST_CONTAINER" SSH_HOST=127.0.0.1 SSH_PORT="$TEST_PORT" SSH_USER=test SSH_PASSWORD=secret bun test
```

Set `TEST_CONTAINER` and `TEST_PORT` to the container and mapped port you created.

The CI workflow owns its Linux SSH service and runs native Windows recovery tests separately. Linux socket-loss tests use real OpenSSH. Local Windows recovery tests use native CIM workers behind an ssh2 server and cmd entrypoint; they do not substitute for an actual Windows OpenSSH server's session/job-object integration test. The systemd adapter's argv and runner behavior are tested at the native manager boundary; full logind logout testing needs a systemd host.

You can use the [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) for visual debugging of this MCP Server:

```sh
bun run inspect
```

## Disclaimer

SSH MCP Server is provided under the [MIT License](./LICENSE). Use at your own risk. This project is not affiliated with or endorsed by any SSH or MCP provider.

## Contributing

We welcome contributions! Please see our [Contributing Guidelines](./CONTRIBUTING.md) for more information.

## Code of Conduct

This project follows a [Code of Conduct](./CODE_OF_CONDUCT.md) to ensure a welcoming environment for everyone.

## Support

If you find SSH MCP Server helpful, consider starring the repository or contributing! Pull requests and feedback are welcome. 