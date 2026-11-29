#!/usr/bin/env bun

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { SSHConnectionManager, type SSHConfig } from './connection';
import {
  RemoteSession, defaultCleanupAge, defaultResultAge, taskUnavailable,
  type ExecutionOutcome, type RemoteOptions, type TaskOutcome, type TransferOutcome, type TransferRequest,
} from './remote';

export { SSHConnectionManager, type SSHConfig } from './connection';
export { createSudoExecution, type SudoExecution } from './remote';

const environmentName = z.string().min(1);

const targetSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1),
  key: z.string().min(1).optional(),
  // decision: reference secrets by environment variable name; not accept inline values because target files are shared while MCP clients inject credentials into the server environment.
  passwordEnv: environmentName.optional(),
  passphraseEnv: environmentName.optional(),
  suPasswordEnv: environmentName.optional(),
  sudoPasswordEnv: environmentName.optional(),
  disableSudo: z.boolean().default(false),
  stateDir: z.string().min(1).optional(),
}).strict()
  .refine(target => target.key === undefined || target.passwordEnv === undefined, { message: 'Use either key or passwordEnv' })
  .refine(target => target.passphraseEnv === undefined || target.key !== undefined, { message: 'passphraseEnv requires key', path: ['passphraseEnv'] });

const configSchema = z.object({
  timeout: z.number().int().min(0).max(2147483647).default(10000),
  maxChars: z.number().int().min(0).default(1000),
  cleanupAge: z.number().int().min(0).default(defaultCleanupAge),
  resultAge: z.number().int().positive().safe().default(defaultResultAge),
  targets: z.record(z.string().min(1), targetSchema)
    .refine(targets => Object.keys(targets).length > 0, { message: 'Configure at least one target' }),
}).strict();

export type TargetConfig = z.output<typeof targetSchema>;

export interface RuntimeConfig {
  timeout: number;
  maxChars: number;
  cleanupAge: number;
  resultAge: number;
  targets: Record<string, TargetConfig>;
}

function configurationError(details: string[]): Error {
  return new Error('Configuration error:\n' + details.join('\n'));
}

export function parseConfig(input: unknown, directory: string): RuntimeConfig {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    throw configurationError(parsed.error.issues.map(issue => `${issue.path.join('.') || 'config'}: ${issue.message}`));
  }
  const { maxChars, targets, ...config } = parsed.data;
  return {
    ...config,
    maxChars: maxChars === 0 ? Infinity : maxChars,
    // decision: resolve relative key paths against the config file; not the server working directory because the MCP client chooses that directory.
    targets: Object.fromEntries(Object.entries(targets).map(([name, target]) => [
      name, target.key === undefined ? target : { ...target, key: resolve(directory, target.key) },
    ])),
  };
}

// Example usage: bun src/index.ts --config=path/to/targets.json
export async function readConfig(args: string[]): Promise<RuntimeConfig> {
  const option = '--config=';
  const unknown = args.find(argument => !argument.startsWith(option));
  if (unknown !== undefined) throw configurationError([`Unknown argument ${unknown.split('=')[0]}; pass the target file with --config=<path>`]);
  if (args.length !== 1 || args[0].length === option.length) throw configurationError(['Pass exactly one --config=<path>']);

  const path = resolve(args[0].slice(option.length));
  let input: unknown;
  try {
    input = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw configurationError([`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`]);
  }
  return parseConfig(input, dirname(path));
}

// Command sanitization and validation
export function sanitizeCommand(command: string, maxChars: number): string {
  if (typeof command !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'Command must be a string');
  }

  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    throw new McpError(ErrorCode.InvalidParams, 'Command cannot be empty');
  }

  // Length check
  if (Number.isFinite(maxChars) && trimmedCommand.length > maxChars) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Command is too long (max ${maxChars} characters)`
    );
  }

  return trimmedCommand;
}

const sessions = new WeakMap<SSHConnectionManager, RemoteSession>();
const lifetime = new AbortController();

// Secrets are read when the target first connects, so one misconfigured target does not block the others.
export async function createSshConfig(target: TargetConfig, environment: NodeJS.ProcessEnv = process.env): Promise<SSHConfig> {
  const secret = (name: string | undefined) => {
    if (name === undefined) return undefined;
    const value = environment[name];
    if (!value) throw new McpError(ErrorCode.InvalidParams, `Environment variable ${name} is not set`);
    return value;
  };

  const sshConfig: SSHConfig = {
    host: target.host,
    port: target.port,
    username: target.user,
    suPassword: secret(target.suPasswordEnv),
    sudoPassword: secret(target.sudoPasswordEnv),
  };

  if (target.passwordEnv !== undefined) {
    sshConfig.password = secret(target.passwordEnv);
  } else if (target.key !== undefined) {
    sshConfig.privateKey = await readFile(target.key, 'utf8');
    sshConfig.passphrase = secret(target.passphraseEnv);
  }

  return sshConfig;
}

function getSession(manager: SSHConnectionManager, options: RemoteOptions = {}): RemoteSession {
  let session = sessions.get(manager);
  if (!session || session.isClosed()) {
    session = new RemoteSession(manager, options);
    sessions.set(manager, session);
  }
  return session;
}

// Owns one lazily connected SSH manager and remote session per configured target.
class TargetSessions {
  private readonly managers = new Map<string, SSHConnectionManager>();
  private readonly pending = new Map<string, Promise<SSHConnectionManager>>();

  constructor(private readonly config: RuntimeConfig) {}

  async session(name: string): Promise<RemoteSession> {
    const manager = await this.manager(name);
    return getSession(manager, {
      stateDir: this.config.targets[name].stateDir,
      cleanupAge: this.config.cleanupAge,
      resultAge: this.config.resultAge,
    });
  }

  owner(taskId: string): RemoteSession | undefined {
    for (const manager of this.managers.values()) {
      const session = sessions.get(manager);
      if (session?.owns(taskId)) return session;
    }
    return undefined;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.managers.values()].map(manager => sessions.get(manager)?.dispose()));
    this.close();
  }

  close(): void {
    for (const manager of this.managers.values()) manager.close();
    this.managers.clear();
  }

  private manager(name: string): Promise<SSHConnectionManager> {
    const manager = this.managers.get(name);
    if (manager) return Promise.resolve(manager);

    let pending = this.pending.get(name);
    if (!pending) {
      pending = createSshConfig(this.config.targets[name])
        .then(config => {
          const created = new SSHConnectionManager(config);
          this.managers.set(name, created);
          return created;
        })
        .finally(() => { this.pending.delete(name); });
      this.pending.set(name, pending);
    }
    return pending;
  }
}

function toolResult(result: ExecutionOutcome) {
  // decision: return command exits as tool results; not protocol errors because exit status and both streams belong to the completed command.
  const content: { type: 'text'; text: string }[] = [];
  const running = 'status' in result;
  if (running) content.push({ type: 'text', text: `Running; next: wait(${JSON.stringify({ taskId: result.taskId })})` });
  else if (result.code !== 0) content.push({ type: 'text', text: `Exit code: ${result.code}` });
  if (result.stdout) content.push({ type: 'text', text: result.stdout });
  if (result.stderr) content.push({ type: 'text', text: `stderr:\n${result.stderr}` });
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    content,
    ...(running ? { structuredContent: { status: result.status, taskId: result.taskId } } : result.code !== 0 ? { isError: true } : {}),
  };
}

function transferResult(result: TransferOutcome) {
  if (!('status' in result)) {
    return { content: [{ type: 'text' as const, text: `${result.direction === 'upload' ? 'Uploaded' : 'Downloaded'} ${result.bytes} bytes to ${result.path}` }] };
  }
  const progress = `${result.transferred}${result.size === undefined ? '' : ` of ${result.size}`} bytes`;
  return {
    content: [{ type: 'text' as const, text: `Running; transferred ${progress}; next: wait(${JSON.stringify({ taskId: result.taskId })})` }],
    structuredContent: { status: result.status, taskId: result.taskId, transferred: result.transferred, ...(result.size === undefined ? {} : { size: result.size }) },
  };
}

function taskResult(result: TaskOutcome) {
  return 'direction' in result ? transferResult(result) : toolResult(result);
}

export interface Execution {
  execute(target: string, command: string, waitMs: number, options?: { sudo?: boolean; signal?: AbortSignal }): Promise<ExecutionOutcome>;
  transfer(target: string, request: TransferRequest, waitMs: number, signal?: AbortSignal): Promise<TransferOutcome>;
  wait(taskId: string, waitMs: number, signal?: AbortSignal): Promise<TaskOutcome>;
}

export function createServer(config: RuntimeConfig, execution: Execution): McpServer {
  // decision: register tools once against an execution boundary; not launch SSH for protocol-only tests because command execution has its own native coverage.
  const server = new McpServer({
    name: 'SSH MCP Server',
    version: '1.5.0',
    capabilities: {
      resources: {},
      tools: {},
    },
  });

  // decision: expose continuation as ordinary tools; not MCP Tasks because it would require client capability negotiation for this existing execution workflow.
  // revisit when supported clients negotiate Tasks consistently.
  const waitMs = z.number().int().min(0).max(2147483647).optional().describe("Wait in milliseconds; defaults to the server timeout. 0 waits until completion.");

  const names = Object.keys(config.targets);
  const sudoNames = names.filter(name => !config.targets[name].disableSudo);
  // decision: list targets only as the tool argument enum; not a listing tool or server instructions because the schema is always visible at call time and validated.
  // revisit when the target count makes the repeated enum a material share of tool context.
  // decision: omit target when one target is configured; not require it because a single target leaves nothing to choose.
  const targetField = (choices: string[]) => names.length > 1
    ? { target: z.enum(choices as [string, ...string[]]).describe('SSH target to operate on') }
    : {};
  const selected = (target: string | undefined) => target ?? names[0];

  server.tool(
    "exec",
    "Execute a remote shell command. If still running, use wait with the returned taskId; do not resubmit the command.",
    {
      ...targetField(names),
      command: z.string().describe("Shell command to execute on the remote SSH server"),
      description: z.string().optional().describe("Optional description of what this command will do"),
      waitMs,
    },
    async ({ target, command, description, waitMs }, extra) => {
      const sanitizedCommand = sanitizeCommand(command, config.maxChars);
      const commandWithDescription = description
        ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
        : sanitizedCommand;
      return toolResult(await execution.execute(selected(target), commandWithDescription, waitMs ?? config.timeout, { signal: extra.signal }));
    }
  );

  if (sudoNames.length) {
    server.tool(
      "sudo-exec",
      "Execute a remote shell command using sudo, with the configured password or passwordless sudo. Continue a running task with wait; do not resubmit.",
      {
        ...targetField(sudoNames),
        command: z.string().describe("Shell command to execute with sudo on the remote SSH server"),
        description: z.string().optional().describe("Optional description of what this command will do"),
        waitMs,
      },
      async ({ target, command, description, waitMs }, extra) => {
        const sanitizedCommand = sanitizeCommand(command, config.maxChars);
        const commandWithDescription = description
          ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
          : sanitizedCommand;
        return toolResult(await execution.execute(selected(target), commandWithDescription, waitMs ?? config.timeout, { sudo: true, signal: extra.signal }));
      }
    );
  }
  // decision: copy files between local and remote paths over SFTP; not return or accept content because files must not pass through model context.
  const transferFields = {
    ...targetField(names),
    localPath: z.string().min(1).describe('File path on the MCP server host; relative paths use the server working directory'),
    remotePath: z.string().min(1).describe('Remote file path; ~/ and relative paths use the SSH account home. Windows accepts C:/ style paths'),
    ...(sudoNames.length ? { sudo: z.boolean().optional().describe('Linux only: copy as root with the sudo-exec elevation, staging content in the task directory') } : {}),
    waitMs,
  };
  for (const direction of ['upload', 'download'] as const) {
    server.tool(
      direction,
      direction === 'upload'
        ? 'Upload a local file to the remote host over SFTP, replacing the remote file in place. If still running, use wait with the returned taskId; do not resubmit.'
        : 'Download a remote file over SFTP, replacing the local file. If still running, use wait with the returned taskId; do not resubmit.',
      transferFields,
      async ({ target, localPath, remotePath, sudo, waitMs }, extra) => {
        const name = selected(target);
        if (sudo === true && config.targets[name].disableSudo) {
          throw new McpError(ErrorCode.InvalidParams, `sudo is disabled for target ${name}`);
        }
        return transferResult(await execution.transfer(name, { direction, localPath, remotePath, sudo: sudo === true }, waitMs ?? config.timeout, extra.signal));
      },
    );
  }
  server.tool(
    'wait',
    'Continue an exec, sudo-exec, upload or download task and return new output or progress. Repeat wait while running; never starts a new command or transfer.',
    {
      taskId: z.string().min(1).describe('Task ID returned by exec, sudo-exec, upload, download or wait'),
      waitMs,
    },
    async ({ taskId, waitMs }, extra) => taskResult(await execution.wait(taskId, waitMs ?? config.timeout, extra.signal)),
  );
  return server;
}

export async function execSshCommandWithConnection(manager: SSHConnectionManager, command: string, stdin?: string) {
  // decision: complete one-shot helpers synchronously; not return handles because their owning helper may close the connection before continuation.
  await manager.ensureConnected();
  return toolResult(await getSession(manager).execute(command, 0, { stdin }));
}

export async function execSshCommand(sshConfig: SSHConfig, command: string, stdin?: string) {
  const manager = new SSHConnectionManager(sshConfig);
  try {
    return await execSshCommandWithConnection(manager, command, stdin);
  } finally {
    await sessions.get(manager)?.dispose();
    manager.close();
  }
}

async function main() {
  const config = await readConfig(process.argv.slice(2));
  const targets = new TargetSessions(config);
  const server = createServer(config, {
    async execute(target, command, waitMs, options = {}) {
      const session = await targets.session(target);
      return session.execute(command, waitMs, { ...options, signal: AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]) });
    },
    async transfer(target, request, waitMs, signal) {
      const session = await targets.session(target);
      return session.transfer(request, waitMs, AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]));
    },
    async wait(taskId, waitMs, signal) {
      const session = targets.owner(taskId);
      if (!session) throw taskUnavailable();
      return session.wait(taskId, waitMs, signal);
    },
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("SSH MCP Server running on stdio");
  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    lifetime.abort(new Error('SSH MCP Server is shutting down'));
    await targets.dispose();
    await server.close();
    process.exit(0);
  };
  server.server.onclose = () => { void cleanup(); };
  process.stdin.once('end', () => { void cleanup(); });
  process.on('SIGINT', () => { void cleanup(); });
  process.on('SIGTERM', () => { void cleanup(); });
  process.on('exit', () => targets.close());
}

const isTestMode = process.env.SSH_MCP_TEST === '1';
const isCliEnabled = process.env.SSH_MCP_DISABLE_MAIN !== '1';

if (isTestMode || isCliEnabled) {
  main().catch((error) => {
    console.error("Fatal error in main():", error);
    process.exit(1);
  });
}
