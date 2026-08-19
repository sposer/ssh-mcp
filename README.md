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
- **Configurable command timeouts** for SSH operations
- Persistent connections return a timeout error when the limit is reached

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

Both tools use the startup timeout and maximum command length documented in [Client Setup](#client-setup). Set `--maxChars=none`, `--maxChars=0`, or `SSH_MCP_MAX_CHARS=none` to remove the default 1000-character command limit. A timeout stops waiting for command output and returns an error. Commands running through a persistent connection may continue remotely and must be stopped separately.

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

## Testing

Run the Bun-native checks:

```sh
bun run typecheck
bun run build
bun test
```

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