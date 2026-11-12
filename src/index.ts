#!/usr/bin/env bun

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readFile } from 'fs/promises';
import { SSHConnectionManager, type SSHConfig } from './connection';
import { RemoteSession, defaultCleanupAge, type ExecutionResult } from './remote';

export { SSHConnectionManager, type SSHConfig } from './connection';
export { createSudoExecution, type SudoExecution } from './remote';

type ConfigKey = 'host' | 'port' | 'user' | 'password' | 'key' | 'suPassword' | 'sudoPassword' | 'timeout' | 'maxChars' | 'disableSudo' | 'stateDir' | 'cleanupAge';
type ArgumentConfig = Partial<Record<ConfigKey, string | null>>;

export interface RuntimeConfig {
  host?: string;
  port: number;
  user?: string;
  password?: string;
  key?: string;
  suPassword?: string;
  sudoPassword?: string;
  timeout: number;
  maxChars: number;
  disableSudo: boolean;
  stateDir?: string;
  cleanupAge: number;
}

const environmentConfigNames = {
  host: 'SSH_MCP_HOST',
  port: 'SSH_MCP_PORT',
  user: 'SSH_MCP_USER',
  password: 'SSH_MCP_PASSWORD',
  key: 'SSH_MCP_KEY',
  suPassword: 'SSH_MCP_SU_PASSWORD',
  sudoPassword: 'SSH_MCP_SUDO_PASSWORD',
  timeout: 'SSH_MCP_TIMEOUT',
  maxChars: 'SSH_MCP_MAX_CHARS',
  stateDir: 'SSH_MCP_STATE_DIR',
  cleanupAge: 'SSH_MCP_CLEANUP_AGE',
} as const satisfies Record<Exclude<ConfigKey, 'disableSudo'>, string>;

// Example usage: bun src/index.ts --host=1.2.3.4 --port=22 --user=root --key=path/to/key --timeout=5000 --disableSudo
export function parseArgv(args: string[] = process.argv.slice(2)): ArgumentConfig {
  const config: ArgumentConfig = {};
  for (const argument of args) {
    if (!argument.startsWith('--')) continue;

    const equalIndex = argument.indexOf('=');
    if (equalIndex === -1) {
      config[argument.slice(2) as ConfigKey] = null;
    } else {
      config[argument.slice(2, equalIndex) as ConfigKey] = argument.slice(equalIndex + 1);
    }
  }
  return config;
}

function hasConfigKey(config: ArgumentConfig, key: ConfigKey): boolean {
  return Object.prototype.hasOwnProperty.call(config, key);
}

function environmentValue(environment: NodeJS.ProcessEnv, key: keyof typeof environmentConfigNames): string | undefined {
  const value = environment[environmentConfigNames[key]];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function argumentOrEnvironmentValue(
  argumentsConfig: ArgumentConfig,
  environment: NodeJS.ProcessEnv,
  key: keyof typeof environmentConfigNames,
): string | null | undefined {
  return hasConfigKey(argumentsConfig, key) ? argumentsConfig[key] : environmentValue(environment, key);
}

function nonEmptyString(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseInteger(value: string | null | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : NaN;
}

function parseMaxChars(value: string | null | undefined): number {
  if (typeof value !== 'string') return 1000;

  if (value.toLowerCase() === 'none') return Infinity;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return 1000;
  return parsed <= 0 ? Infinity : parsed;
}

function resolveDisableSudo(argumentsConfig: ArgumentConfig, environment: NodeJS.ProcessEnv): boolean {
  if (hasConfigKey(argumentsConfig, 'disableSudo')) return true;

  const value = environment.SSH_MCP_DISABLE_SUDO;
  if (value === undefined || value === '') return false;

  switch (value.toLowerCase()) {
    case '1':
    case 'true':
      return true;
    case '0':
    case 'false':
      return false;
    default:
      throw new Error('Configuration error:\nInvalid SSH_MCP_DISABLE_SUDO; expected 1, true, 0, or false');
  }
}

export function resolveRuntimeConfig(argumentsConfig: ArgumentConfig, environment: NodeJS.ProcessEnv): RuntimeConfig {
  const authenticationFromArguments = hasConfigKey(argumentsConfig, 'password') || hasConfigKey(argumentsConfig, 'key');
  const password = authenticationFromArguments
    ? nonEmptyString(argumentsConfig.password)
    : environmentValue(environment, 'password');
  const key = authenticationFromArguments
    ? nonEmptyString(argumentsConfig.key)
    : environmentValue(environment, 'key');
  const portValue = argumentOrEnvironmentValue(argumentsConfig, environment, 'port');
  const timeoutValue = argumentOrEnvironmentValue(argumentsConfig, environment, 'timeout');

  return {
    host: nonEmptyString(argumentOrEnvironmentValue(argumentsConfig, environment, 'host')),
    port: parseInteger(portValue, 22),
    user: nonEmptyString(argumentOrEnvironmentValue(argumentsConfig, environment, 'user')),
    password,
    key,
    suPassword: nonEmptyString(argumentOrEnvironmentValue(argumentsConfig, environment, 'suPassword')),
    sudoPassword: nonEmptyString(argumentOrEnvironmentValue(argumentsConfig, environment, 'sudoPassword')),
    timeout: parseInteger(timeoutValue, 60000),
    maxChars: parseMaxChars(argumentOrEnvironmentValue(argumentsConfig, environment, 'maxChars')),
    disableSudo: resolveDisableSudo(argumentsConfig, environment),
    stateDir: nonEmptyString(argumentOrEnvironmentValue(argumentsConfig, environment, 'stateDir')),
    cleanupAge: parseInteger(argumentOrEnvironmentValue(argumentsConfig, environment, 'cleanupAge'), defaultCleanupAge),
  };
}

export function validateConfig(config: RuntimeConfig): void {
  const errors: string[] = [];
  if (!config.host) errors.push('Missing required --host or SSH_MCP_HOST');
  if (!config.user) errors.push('Missing required --user or SSH_MCP_USER');
  if (isNaN(config.port) || config.port < 1 || config.port > 65535) {
    errors.push('Invalid --port or SSH_MCP_PORT');
  }
  if (isNaN(config.timeout) || config.timeout < 0) {
    errors.push('Invalid --timeout or SSH_MCP_TIMEOUT');
  }
  if (isNaN(config.cleanupAge) || config.cleanupAge < 0) {
    errors.push('Invalid --cleanupAge or SSH_MCP_CLEANUP_AGE');
  }
  if (errors.length > 0) {
    throw new Error('Configuration error:\n' + errors.join('\n'));
  }
}

const isTestMode = process.env.SSH_MCP_TEST === '1';
const isCliEnabled = process.env.SSH_MCP_DISABLE_MAIN !== '1';
const runtimeConfig = (isCliEnabled || isTestMode)
  ? resolveRuntimeConfig(parseArgv(), process.env)
  : resolveRuntimeConfig({}, {});

if (isCliEnabled) {
  validateConfig(runtimeConfig);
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

let connectionManager: SSHConnectionManager | null = null;
let connectionManagerPromise: Promise<SSHConnectionManager> | null = null;
const sessions = new WeakMap<SSHConnectionManager, RemoteSession>();
const lifetime = new AbortController();

async function createSshConfig(config: RuntimeConfig): Promise<SSHConfig> {
  if (!config.host || !config.user) {
    throw new McpError(ErrorCode.InvalidParams, 'Missing required host or username');
  }

  const sshConfig: SSHConfig = {
    host: config.host,
    port: config.port,
    username: config.user,
    suPassword: config.suPassword,
    sudoPassword: config.sudoPassword,
  };

  if (config.password) {
    sshConfig.password = config.password;
  } else if (config.key) {
    sshConfig.privateKey = await readFile(config.key, 'utf8');
  }

  return sshConfig;
}

async function getConnectionManager(): Promise<SSHConnectionManager> {
  if (connectionManager) return connectionManager;

  if (!connectionManagerPromise) {
    connectionManagerPromise = createSshConfig(runtimeConfig)
      .then(config => {
        connectionManager = new SSHConnectionManager(config);
        return connectionManager;
      })
      .finally(() => {
        connectionManagerPromise = null;
      });
  }

  return connectionManagerPromise;
}

async function getSession(manager: SSHConnectionManager, signal?: AbortSignal): Promise<RemoteSession> {
  await manager.ensureConnected(signal);
  let session = sessions.get(manager);
  if (!session || session.isClosed()) {
    session = new RemoteSession(manager, { stateDir: runtimeConfig.stateDir, cleanupAge: runtimeConfig.cleanupAge });
    sessions.set(manager, session);
  }
  return session;
}

function toolResult(result: ExecutionResult) {
  // decision: return command exits as tool results; not protocol errors because exit status and both streams belong to the completed command.
  const content: { type: 'text'; text: string }[] = [];
  if (result.code !== 0) content.push({ type: 'text', text: `Exit code: ${result.code}` });
  if (result.stdout) content.push({ type: 'text', text: result.stdout });
  if (result.stderr) content.push({ type: 'text', text: `stderr:\n${result.stderr}` });
  if (!content.length) content.push({ type: 'text', text: '' });
  return { content, ...(result.code !== 0 ? { isError: true } : {}) };
}

async function execute(manager: SSHConnectionManager, command: string, options: { stdin?: string; sudo?: boolean; signal?: AbortSignal } = {}) {
  const session = await getSession(manager, options.signal);
  return session.execute(command, runtimeConfig.timeout, options);
}

export function createServer(
  config: RuntimeConfig,
  run: (command: string, options: { sudo?: boolean; signal: AbortSignal }) => Promise<ExecutionResult>,
): McpServer {
  // decision: register tools once against an execution boundary; not launch SSH for protocol-only tests because command execution has its own native coverage.
  const server = new McpServer({
    name: 'SSH MCP Server',
    version: '1.5.0',
    capabilities: {
      resources: {},
      tools: {},
    },
  });

  server.tool(
    "exec",
    "Execute a shell command on the remote SSH server and return the output.",
    {
      command: z.string().describe("Shell command to execute on the remote SSH server"),
      description: z.string().optional().describe("Optional description of what this command will do"),
    },
    async ({ command, description }, extra) => {
      const sanitizedCommand = sanitizeCommand(command, config.maxChars);
      const commandWithDescription = description
        ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
        : sanitizedCommand;
      return toolResult(await run(commandWithDescription, { signal: extra.signal }));
    }
  );

  if (!config.disableSudo) {
    server.tool(
      "sudo-exec",
      "Execute a shell command on the remote SSH server using sudo. Will use sudo password if provided, otherwise assumes passwordless sudo.",
      {
        command: z.string().describe("Shell command to execute with sudo on the remote SSH server"),
        description: z.string().optional().describe("Optional description of what this command will do"),
      },
      async ({ command, description }, extra) => {
        const sanitizedCommand = sanitizeCommand(command, config.maxChars);
        const commandWithDescription = description
          ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
          : sanitizedCommand;
        return toolResult(await run(commandWithDescription, { sudo: true, signal: extra.signal }));
      }
    );
  }
  return server;
}

export async function execSshCommandWithConnection(manager: SSHConnectionManager, command: string, stdin?: string) {
  return toolResult(await execute(manager, command, { stdin }));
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
  const server = createServer(runtimeConfig, async (command, options) => {
    const manager = await getConnectionManager();
    return execute(manager, command, { ...options, signal: AbortSignal.any([lifetime.signal, options.signal]) });
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("SSH MCP Server running on stdio");
  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    lifetime.abort(new Error('SSH MCP Server is shutting down'));
    if (connectionManager) {
      await sessions.get(connectionManager)?.dispose();
      connectionManager.close();
      connectionManager = null;
    }
    await server.close();
    process.exit(0);
  };
  server.server.onclose = () => { void cleanup(); };
  process.stdin.once('end', () => { void cleanup(); });
  process.on('SIGINT', () => { void cleanup(); });
  process.on('SIGTERM', () => { void cleanup(); });
  process.on('exit', () => connectionManager?.close());
}

if (isTestMode || isCliEnabled) {
  main().catch((error) => {
    console.error("Fatal error in main():", error);
    connectionManager?.close();
    process.exit(1);
  });
}
