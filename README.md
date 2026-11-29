# SSH MCP Server

[Source](https://git.heue.top/Craft/ssh-mcp) · [MIT License](./LICENSE)

**SSH MCP Server** is a local Model Context Protocol (MCP) server that exposes SSH control for Linux and Windows systems, enabling LLMs and other MCP clients to execute shell commands securely via SSH.

This fork is distributed as `@craft/ssh-mcp` through Gitea Registry. It is based on [tufantunc/ssh-mcp](https://github.com/tufantunc/ssh-mcp).

## Contents

- [Quick Start](#quick-start)
- [Features](#features)
- [Installation](#installation)
- [Client Setup](#client-setup)
- [Recovery and Remote State](#recovery-and-remote-state)
- [Development](#development)
- [Testing](#testing)
- [Publishing](#publishing)
- [Disclaimer](#disclaimer)
- [Support](#support)

## Quick Start

- [Install](#installation) SSH MCP Server
- [Configure](#client-setup) SSH MCP Server
- [Set up](#client-setup) your MCP Client (e.g. Claude Desktop, Cursor, etc)
- Execute remote shell commands on your Linux or Windows server via natural language

## Features

- MCP-compliant server exposing SSH capabilities
- Execute shell commands on remote Linux and Windows systems
- Upload and download single files over SFTP without passing their content through the model
- Several SSH targets, on different hosts or accounts, behind one set of tools
- Secure authentication via password or SSH key
- Built and executed with Bun, TypeScript, and the official MCP SDK
- Unlimited recovery of transient SSH transport failures with capped retry backoff
- Resume the same remote task after reconnecting, without replaying an uncertain command
- Short waits with resumable tasks, incremental output and automatic task-file cleanup

### Tools

When the server has more than one target, `exec`, `sudo-exec`, `upload` and `download` take a required `target` argument whose allowed values are the configured target names. With a single target the argument is not offered. `wait` needs only the `taskId`; it continues the task on the target that started it.

- `exec`: Execute a shell command on the remote server
  - **Parameters:**
    - `target` (required with several targets): Configured target name
    - `command` (required): Shell command to execute on the remote SSH server
    - `description` (optional): Optional description of what this command will do (appended as a comment)
    - `waitMs` (optional): How long to wait for completion; defaults to `timeout`, with `0` waiting indefinitely

- `sudo-exec`: Execute a shell command with sudo elevation
  - **Parameters:**
    - `target` (required with several targets): Configured target name; targets with `disableSudo` are not allowed
    - `command` (required): Shell command to execute as root using sudo
    - `description` (optional): Optional description of what this command will do (appended as a comment)
    - `waitMs` (optional): How long to wait for completion; defaults to `timeout`, with `0` waiting indefinitely
  - **Notes:**
    - Requires `sudoPasswordEnv` on the target for password-protected sudo
    - Set `disableSudo` on a target to exclude it
    - For persistent root access, configure `suPasswordEnv` instead to establish a root shell
    - The tool is not registered when every target disables sudo

- `upload`: Copy a file from the MCP server host to the remote host over SFTP
  - **Parameters:**
    - `target` (required with several targets): Configured target name
    - `localPath` (required): Source file on the MCP server host; relative paths use the server's working directory
    - `remotePath` (required): Destination file; `~/...` and relative paths use the SSH account home, and Windows accepts `C:/...` paths
    - `sudo` (optional): Linux only; write the destination as root through the `sudo-exec` elevation
    - `waitMs` (optional): How long to wait for completion; defaults to `timeout`, with `0` waiting indefinitely

- `download`: Copy a remote file to the MCP server host over SFTP
  - **Parameters:**
    - `target` (required with several targets): Configured target name
    - `localPath` (required): Destination file on the MCP server host, resolved like `upload`
    - `remotePath` (required): Source file, resolved like `upload`
    - `sudo` (optional): Linux only; read the source as root through the `sudo-exec` elevation
    - `waitMs` (optional): How long to wait for completion; defaults to `timeout`, with `0` waiting indefinitely

Both transfer tools copy one regular file and do not create parent directories. The destination is created or overwritten in place. Completion returns `Uploaded <bytes> bytes to <path>` or `Downloaded <bytes> bytes to <path>`. The `sudo` parameter is not offered when every target disables sudo, and a `sudo` copy on a target with `disableSudo` is rejected.

- `wait`: Continue any tool's task without running the command or transfer again
  - `taskId` (required): The handle returned by a running task
  - `waitMs` (optional): The same waiting window used by the other tools

If a waiting window ends before completion, the result is successful and starts with `Running; next: wait({"taskId":"…"})`, followed by any new stdout and stderr. `structuredContent` contains only `status: "running"` and `taskId`. Call `wait` until the command finishes; do not repeat `exec` or `sudo-exec`. Each response contains only output not returned previously, and completion uses the normal exit-code result.

A running transfer reports `Running; transferred <bytes> of <size> bytes; next: wait({"taskId":"…"})`, omitting `of <size>` when the source size is unknown. Its `structuredContent` adds `transferred` and, when known, `size`. Call `wait` until the transfer finishes; do not repeat `upload` or `download`.

Command length and default wait settings are documented in [Client Setup](#client-setup). Set `maxChars` to `0` to remove the default 1000-character command limit. Host shell limits still apply. See [Recovery and Remote State](#recovery-and-remote-state) for task retention, cancellation and cleanup.

## Installation

Bun 1.3 or newer is required for dependency management and execution. Normal use runs the published package; no repository clone, local build, or `cwd` setting is required.

### Registry access

Configure the `@craft` scope in your **user-level** `.npmrc` (`~/.npmrc`, or `%USERPROFILE%\.npmrc` on Windows):

```ini
@craft:registry=https://git.heue.top/api/packages/Craft/npm/
//git.heue.top/api/packages/Craft/npm/:_authToken=${GITEA_PACKAGE_TOKEN}
```

The registry URL is `https://git.heue.top/api/packages/Craft/npm/`. Keep the default registry at npmjs: public dependencies still come from npmjs, so do not replace the default `registry` setting with the Gitea URL. The repository's [`.npmrc`](.npmrc) provides the same scoped configuration for source development and CI; package consumers need their own user-level configuration.

When package access requires authentication, create a Gitea personal access token with `read:package` for an account with read access to the package. Supply it as `GITEA_PACKAGE_TOKEN` in the environment of the shell or MCP client launching `bunx`; keep the variable reference in `.npmrc`, not a literal token. For anonymous package access, omit the `_authToken` line.

Package access follows the owning Gitea user or organization (`Craft`), not the visibility of a linked repository. The package can be associated with the `ssh-mcp` repository after its first publication; that association does not define package permissions.

### Run the package

```bash
bunx --bun --package @craft/ssh-mcp@latest ssh-mcp --config=/path/to/targets.json
```

The package name is `@craft/ssh-mcp`; its executable remains `ssh-mcp`, backed by `build/index.js`. Omit `--config` if the server starts in the directory containing `targets.json` and no [legacy single-target configuration](#legacy-single-target-configuration) is set.

`@latest` checks the registry when the server starts. Restart the MCP server to pick up an upgrade; a running server does not update itself. Replace `@latest` with a published fixed version for reproducible use or rollback.

## Client Setup

You can configure your IDE or LLM like Cursor, Windsurf, Claude Desktop to use this MCP Server.

### Target file

The server selects one configuration at startup, in this order:

1. `--config=<path>` reads the specified JSON file. A relative path resolves against the server's working directory; use an absolute path if the MCP client controls that directory.
2. [Legacy single-target configuration](#legacy-single-target-configuration) applies when a legacy CLI flag or a nonempty `SSH_MCP_HOST` or `SSH_MCP_USER` is set.
3. Otherwise the server reads `targets.json` in its working directory. It does not search parent directories.

The server does not combine sources or fall back if the selected configuration is missing or invalid. Missing file errors show the path the server tried.

```json
{
  "timeout": 10000,
  "targets": {
    "web": {
      "host": "web.example.com",
      "user": "automation",
      "key": "keys/web_ed25519",
      "passphraseEnv": "SSH_WEB_PASSPHRASE",
      "disableSudo": true
    },
    "db": {
      "host": "db.example.com",
      "port": 2222,
      "user": "admin",
      "passwordEnv": "SSH_DB_PASSWORD",
      "sudoPasswordEnv": "SSH_DB_PASSWORD"
    }
  }
}
```

Top-level settings apply to every target:

| Setting | Meaning | Default |
| --- | --- | --- |
| `targets` | Target names mapped to their settings; at least one | Required |
| `timeout` | Default wait window in milliseconds; `0` waits indefinitely | `10000` |
| `maxChars` | Maximum command length; `0` removes the limit | `1000` |
| `cleanupAge` | Orphan retention in milliseconds; `0` disables orphan collection | `86400000` |
| `resultAge` | Uncollected task retention in milliseconds; must be positive | `86400000` |

Each target accepts:

| Setting | Meaning | Default |
| --- | --- | --- |
| `host` | SSH host | Required |
| `user` | SSH account | Required |
| `port` | SSH port | `22` |
| `key` | Private key path; a relative path resolves against the target file's directory | None |
| `passwordEnv` | Variable holding the SSH password; cannot be combined with `key` | None |
| `passphraseEnv` | Variable holding the private key passphrase; requires `key` | None |
| `sudoPasswordEnv` | Variable holding the sudo password | None |
| `suPasswordEnv` | Variable holding the root password for a persistent `su` shell | None |
| `disableSudo` | Exclude the target from `sudo-exec` and sudo transfers | `false` |
| `stateDir` | Remote task root, absolute or `~/...` | `~/.local/ssh-mcp/tasks` |

Target names become the allowed values of the tools' `target` argument. Each target connects on first use and keeps its own SSH connection and remote task instance.

Secret values never appear in the target file. Each `*Env` setting names an environment variable of the MCP server process, read when that target first connects. A missing or empty variable fails calls to that target with an error naming the variable, while other targets keep working. Several settings can name the same variable, as `db` does for its SSH and sudo password. Environment variables keep secrets out of shared files and process listings, but they are not a secret store and remain plaintext if written directly into an MCP client configuration file.

### Legacy single-target configuration

Existing clients can keep `--host=<host>` and `--user=<user>` or set `SSH_MCP_HOST` and `SSH_MCP_USER` in the server's environment. No target file is needed. Do not pass legacy flags alongside `--config`; use `--config` alone to select a file even if the old environment settings are still present.

| Setting | CLI | Environment |
| --- | --- | --- |
| Host | `--host=<host>` | `SSH_MCP_HOST` |
| Account | `--user=<user>` | `SSH_MCP_USER` |
| Port | `--port=<port>` | `SSH_MCP_PORT` |
| Private key path | `--key=<path>` | `SSH_MCP_KEY` |
| Default wait | `--timeout=<ms>` | `SSH_MCP_TIMEOUT` |
| Command length | `--maxChars=<limit>` | `SSH_MCP_MAX_CHARS` |
| Disable sudo | `--disableSudo` | `SSH_MCP_DISABLE_SUDO` |
| Remote task root | `--stateDir=<path>` | `SSH_MCP_STATE_DIR` |
| Orphan retention | `--cleanupAge=<ms>` | `SSH_MCP_CLEANUP_AGE` |
| Result retention | `--resultAge=<ms>` | `SSH_MCP_RESULT_AGE` |

Flags override their corresponding environment settings. In this mode, relative key paths resolve against the server's working directory, `--maxChars=none` still removes the limit, and `SSH_MCP_DISABLE_SUDO` accepts `1`, `true`, `0`, or `false`.

Inject credentials with `SSH_MCP_PASSWORD`, `SSH_MCP_PASSPHRASE`, `SSH_MCP_SU_PASSWORD`, or `SSH_MCP_SUDO_PASSWORD`. These variables alone do not select legacy mode. `--key` overrides an inherited password; otherwise `SSH_MCP_PASSWORD` takes precedence over `SSH_MCP_KEY`. If an existing launch command passes `--password`, `--passphrase`, `--suPassword`, or `--sudoPassword`, move the value to its corresponding environment variable before upgrading.

### MCP clients

Complete [registry access](#registry-access) first. This standard MCP client configuration inherits `GITEA_PACKAGE_TOKEN`, when registry authentication is needed, and the variables named in the target file from the MCP client's environment:

```json
{
  "mcpServers": {
    "ssh-mcp": {
      "command": "bunx",
      "args": ["--bun", "--package", "@craft/ssh-mcp@latest", "ssh-mcp", "--config=/path/to/targets.json"]
    }
  }
}
```

### ohmo

Configure [registry access](#registry-access), then insert this entry in ohmo's MCP server map:

```json
{
  "ssh-example": {
    "type": "stdio",
    "command": "bunx",
    "args": [
      "--bun",
      "--package",
      "@craft/ssh-mcp@latest",
      "ssh-mcp",
      "--config=/path/to/targets.json"
    ],
    "credentials": [
      {
        "auth_source": "gitea_packages_read",
        "target": "env",
        "key": "GITEA_PACKAGE_TOKEN",
        "prefix": ""
      },
      {
        "auth_source": "ssh_web_passphrase",
        "target": "env",
        "key": "SSH_WEB_PASSPHRASE",
        "prefix": ""
      },
      {
        "auth_source": "ssh_db_password",
        "target": "env",
        "key": "SSH_DB_PASSWORD",
        "prefix": ""
      }
    ]
  }
}
```

`credentials` is an ohmo-specific feature, not a generic MCP configuration field. It injects stored credentials into the launched process's environment under the variable names referenced by the [target file](#target-file) above. The source names are synthetic: reuse your existing SSH authentication sources instead of creating duplicates. Include the Gitea credential according to [registry access](#registry-access).

If the required sources do not already exist, create them interactively:

```sh
ohmo auth login --source gitea_packages_read
ohmo auth login --source ssh_web_passphrase
ohmo auth login --source ssh_db_password
```

The Gitea source holds the read token described above. The SSH sources hold the `web` key passphrase and the `db` password, which that target uses for both SSH and sudo. No local clone, build path, or `cwd` is needed.

### Claude Code

You can add this MCP server to Claude Code using the `claude mcp add` command. This is the recommended method for Claude Code.

Launch Claude Code with the variables named in the [target file](#target-file) in its environment, then register the server with that file:

```bash
claude mcp add --transport stdio ssh-mcp -- bunx --bun --package @craft/ssh-mcp@latest ssh-mcp --config=/path/to/targets.json
```

With `--config`, set wait windows, command length and other settings in the target file.

**Installation Scopes:**

You can specify the scope when adding the server:

- **Local scope** (default): For personal use in the current project
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope local -- bunx --bun --package @craft/ssh-mcp@latest ssh-mcp --config=/path/to/targets.json
  ```

- **Project scope**: Share the server definition with your team. Do not place credentials in the shared `.mcp.json` file.
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope project -- bunx --bun --package @craft/ssh-mcp@latest ssh-mcp --config=/path/to/targets.json
  ```

- **User scope**: Available across all your projects
  ```bash
  claude mcp add --transport stdio ssh-mcp --scope user -- bunx --bun --package @craft/ssh-mcp@latest ssh-mcp --config=/path/to/targets.json
  ```


**Verify Installation:**

After adding the server, restart Claude Code and ask it to execute a command:
```
"Can you run 'ls -la' on the remote server?"
```

For more information about MCP in Claude Code, see the [official documentation](https://docs.claude.com/en/docs/claude-code/mcp).

## Recovery and Remote State

### Execution and retries

Transient failures such as `No response from server`, `ECONNRESET` and a lost SSH channel are retried without a count limit. Authentication failures and permanent name-resolution failures are returned instead. Completed commands return stdout unchanged and, when present, a separate text block labeled `stderr`. A nonzero exit adds the exit code and sets `isError`; stderr alone does not make a successful command fail. Output is not trimmed, deduplicated or summarized.

Each `exec` or `sudo-exec` call creates a separate task, even when command text is identical. A running result exposes its `taskId` for `wait`; the MCP-instance UUID remains internal. SSH reconnects retain the same task identity. The remote worker atomically claims the task before starting the command, so a lost submission response can be retried without replaying the business command.

`timeout` and per-call `waitMs` are milliseconds of wall-clock waiting, including initialization and SSH recovery. The default window is 10 seconds; `0` waits indefinitely. Reaching the window returns a continuation handle instead of an error and never terminates the remote command. The MCP client's own request deadline is independent: cancellation stops only that waiter and cannot guarantee delivery of a new handle. If a handle is already known, it remains usable through `wait`.

Idle tasks are not polled for output. `resultAge` is a positive millisecond retention window from the last wait; active waiters keep their task alive. After expiration, the handle is unavailable and the instance checks only for eventual completion and cleanup, without resubmitting or killing the command.

This is not a transaction over arbitrary shell side effects. After a host reboot, a worker crash or loss of its task records, an uncertain task is reported without replay. Inspect the remote effects before issuing a new tool call. Handles belong to the running MCP process; restarting it creates a new instance and does not resume previous tasks.

### File transfers

Each `upload` or `download` call creates a separate transfer task whose handle follows the same waiting-window and `resultAge` rules as commands. The copy runs in the MCP server process over an SFTP channel, so a reached window, waiter cancellation or handle expiry ends only the wait, while stopping the MCP server stops the copy. Data moves in 32 KiB requests with bounded parallelism. After a transient SSH failure, the transfer reconnects and continues from the last contiguous confirmed offset without truncating data already written.

The destination is written in place instead of through a temporary file and rename, so an existing file keeps its owner, mode, hard links and symlink target. A failed or interrupted transfer can leave a partially written destination. A download opens the local file only after the remote source opens, so a missing source leaves the local file unchanged. Downloads read until end of file and use the reported size only as progress, so `/proc` files and growing files copy their actual content. An upload fails if the local file shrinks during the copy.

With `sudo`, the SSH account stages content in a private `0600` file in the instance's task directory, and the elevated shell copies it with `cat` to or from the target. An existing root-owned destination keeps its owner and mode. Relative and `~/...` paths still refer to the SSH account home. The staging file is deleted after the copy; a file left by an interrupted transfer is removed with the instance.

### Host footprint and cleanup

The task root is under the SSH account's home on both Linux and Windows. A target's `stateDir` replaces that root and accepts an absolute path or `~/...`. Instances use separate UUID directories, with task directories beneath them; a new SSH connection does not invalidate another instance.

After complete result collection, the handle is released and the command and stdout/stderr files are deleted, including results with nonzero exit status. Collected or expired, unstarted task IDs remain in the instance's lightweight receipt ledger, preventing delayed submissions from recreating retired tasks. Normal MCP shutdown removes an idle instance. An unavailable SSH connection defers cleanup without changing the collected command result.

Heartbeats protect live instances. Initialization and completed-task cleanup opportunistically collect other instances whose own lease has expired and whose recorded processes are no longer alive. A short-retention client does not shorten a peer's retention. `cleanupAge` is in milliseconds; its default is 24 hours and `0` disables orphan collection. Running or indeterminate processes are retained rather than deleted. No background host cleanup service is installed, so orphan collection needs a later ssh-mcp operation.

### Remote prerequisites

- Linux requires `/proc` and native shell tools including `flock`, `setsid`, `nohup`, `base64`, `tail`, `head` and `stat`. Persistent su sessions configured with `suPasswordEnv` additionally require util-linux `script`; they preserve an interactive PTY, current directory and exported shell variables across calls.
- On systemd hosts, the launcher uses a transient system scope when already authorized, or an already-lingering user scope. It preserves cwd, environment and stdin and never enables lingering or modifies logind settings. Without an available independent manager, native detached processes remain subject to the host's logout cleanup policy. If that policy terminates a worker, the completion record is uncertain and the command is not replayed.
- File transfers require the SSH server's SFTP subsystem. Transfers with `sudo` are Linux only and run `sh`, `cat` and `rm` through the configured sudo or su elevation.
- Windows requires Windows PowerShell 5.1 or newer, local CIM `Win32_Process.Create` access and native cross-session mutex support for the SSH account. An independent CIM monitor runs the configured OpenSSH default shell and retains output outside the SSH channel. No scheduled task, service, extra port or global shell setting is installed. Control data travels through stdin, avoiding cmd's 8191-character control-command limit; the business shell and process environment retain their own native limits.

## Development

Clone the current source repository and install the locked dependencies:

```sh
git clone https://git.heue.top/Craft/ssh-mcp.git
cd ssh-mcp
bun install --frozen-lockfile
```

Use the same [registry configuration](#registry-access) for source work. Run the existing source entrypoint with a [target file](#target-file):

```sh
bun run start -- --config=/path/to/targets.json
```

See [Testing](#testing) for the validation scripts and [AGENTS.md](./AGENTS.md) for project development conventions.

## Testing

Run the Bun-native checks:

```sh
bun run typecheck
bun run build
bun test
```

The default suite tests configuration, shared MCP tool registration and results through the SDK's in-memory transport, and SSH transport and file-transfer behavior against an in-process ssh2 fixture with an SFTP subsystem. It does not spawn subprocesses or local shells.

Run the process and native-controller integration suite explicitly:

```sh
bun run test:native
```

This includes the default suite plus real stdio startup, command execution, recovery and cleanup. Native Windows tests run on Windows through cmd, PowerShell and CIM without console windows. Linux file-protocol tests run locally on Linux or through an explicitly selected Docker container. Live SSH tests require a disposable target selected with `SSH_MCP_TEST_CONTAINER`, `SSH_HOST`, `SSH_PORT`, `SSH_USER` and `SSH_PASSWORD`; su/sudo preparation modifies only that container. Live transfer tests use the container's OpenSSH SFTP subsystem and check content and ownership through `docker exec`. Do not select a production container.

To exercise the Linux integration path with a disposable LinuxServer OpenSSH container, prepare its native PTY utility and select it explicitly:

```sh
TEST_CONTAINER=ssh-mcp-test
TEST_PORT=2222
docker exec "$TEST_CONTAINER" apk add --no-cache util-linux-misc
SSH_MCP_TEST_CONTAINER="$TEST_CONTAINER" SSH_HOST=127.0.0.1 SSH_PORT="$TEST_PORT" SSH_USER=test SSH_PASSWORD=secret bun run test:native
```

Set `TEST_CONTAINER` and `TEST_PORT` to the container and mapped port you created.

Both CI platform jobs run `test:native`; the Linux job owns its disposable SSH service, and the Windows job covers native recovery. Linux socket-loss tests use real OpenSSH. Local Windows recovery tests use native CIM workers behind an ssh2 server and cmd entrypoint; they do not substitute for an actual Windows OpenSSH server's session/job-object integration test. Windows SFTP transfers, including `C:/...` paths, have no live test. The systemd adapter's argv and runner behavior are tested at the native manager boundary; full logind logout testing needs a systemd host.

You can use the [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) for visual debugging of this MCP Server:

```sh
bun run inspect -- --config=/path/to/targets.json
```

## Publishing

The single [CI workflow](.github/workflows/ci.yml) validates and publishes this fork. Its Linux `test` job runs the SSH integration checks, and its `windows` job runs native Windows tests. Pull requests only validate. The `publish` job needs both jobs to pass and runs only for pushes to `main`; there is no separate release workflow.

### Prerequisites

- Gitea Registry must accept npm packages under the `Craft` owner. Package permissions follow [registry access](#registry-access).
- Set the repository CI secret `GITEA_PACKAGE_TOKEN` to a Gitea personal access token with `write:package`. The token's account must also have actual write access to packages owned by `Craft`; the token scope alone does not grant owner access. The default `GITEA_TOKEN` is not used for package publishing.
- Provide CI runners for the workflow's Linux and Windows jobs, including support for the Linux job's disposable SSH service. The same workflow can be used on Gitea Actions with compatible runners and Actions support; it uses the same workflow path and registry configuration.

### Version and publication lifecycle

The publish job installs dependencies with `bun install --frozen-lockfile`, then changes only its checkout's `package.json` version to `${baseVersion}-main.${github.run_id}.${github.run_attempt}`. `baseVersion` is the checked-in package version; for example, `1.5.0` with run ID `123` and attempt `1` becomes `1.5.0-main.123.1`.

It then runs `bun publish --tag latest` using the repository [`.npmrc`](.npmrc) and the CI secret. Publishing invokes the existing `prepack` script to build `build/index.js`, publishes `@craft/ssh-mcp`, and updates the `latest` tag. The generated version stays in the publishing checkout: no version commit or Git tag is created, so there is no version-bump commit loop.

Each `main` push whose validation and publication succeed leaves a package version in Gitea Registry. The workflow does not delete package versions automatically. Consumers can follow `@latest` or pin a published version as described in [Installation](#run-the-package).

## Disclaimer

SSH MCP Server is provided under the [MIT License](./LICENSE). Use at your own risk. This project is not affiliated with or endorsed by any SSH or MCP provider.

## Contributing

We welcome contributions! Please see our [Contributing Guidelines](./CONTRIBUTING.md) for more information.

## Code of Conduct

This project follows a [Code of Conduct](./CODE_OF_CONDUCT.md) to ensure a welcoming environment for everyone.

## Support

If you find SSH MCP Server helpful, consider starring the repository or contributing! Pull requests and feedback are welcome. 