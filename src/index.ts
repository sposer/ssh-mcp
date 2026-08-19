#!/usr/bin/env bun

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { Client, ClientChannel } from 'ssh2';
import { z } from 'zod';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';

type ConfigKey = 'host' | 'port' | 'user' | 'password' | 'key' | 'suPassword' | 'sudoPassword' | 'timeout' | 'maxChars' | 'disableSudo';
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
export function sanitizeCommand(command: string): string {
  if (typeof command !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'Command must be a string');
  }

  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    throw new McpError(ErrorCode.InvalidParams, 'Command cannot be empty');
  }

  // Length check
  if (Number.isFinite(runtimeConfig.maxChars) && trimmedCommand.length > runtimeConfig.maxChars) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Command is too long (max ${runtimeConfig.maxChars} characters)`
    );
  }

  return trimmedCommand;
}

// Escape command for use in shell contexts (like pkill)
export function escapeCommandForShell(command: string): string {
  // Replace single quotes with escaped single quotes
  return command.replace(/'/g, "'\"'\"'");
}

export interface SudoExecution {
  command: string;
  stdin?: string;
}

export function createSudoExecution(command: string, sudoPassword?: string): SudoExecution {
  const escapedCommand = command.replace(/'/g, "'\\''");
  if (!sudoPassword) {
    return { command: `sudo -n sh -c '${escapedCommand}'` };
  }

  return {
    command: `sudo -p "" -S sh -c '${escapedCommand}'`,
    stdin: `${sudoPassword}\n`,
  };
}

// SSH Connection Manager to maintain persistent connection
export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  suPassword?: string;
  sudoPassword?: string;  // Password for sudo commands specifically (if different from suPassword)
}

export class SSHConnectionManager {
  private conn: Client | null = null;
  private sshConfig: SSHConfig;
  private isConnecting = false;
  private connectionPromise: Promise<void> | null = null;
  private suShell: ClientChannel | null = null;
  private suPrompt: string | null = null;
  private suPromise: Promise<void> | null = null;
  private suExecutionQueue: Promise<void> = Promise.resolve();
  private isElevated = false;

  constructor(config: SSHConfig) {
    this.sshConfig = config;
  }

  async connect(): Promise<void> {
    if (this.conn && this.isConnected()) {
      return; // Already connected
    }

    if (this.isConnecting && this.connectionPromise) {
      return this.connectionPromise; // Wait for ongoing connection
    }

    this.isConnecting = true;
    this.connectionPromise = new Promise((resolve, reject) => {
      this.conn = new Client();

      const timeoutId = setTimeout(() => {
        this.conn?.end();
        this.conn = null;
        this.isConnecting = false;
        this.connectionPromise = null;
        reject(new McpError(ErrorCode.InternalError, 'SSH connection timeout'));
      }, 30000); // 30 seconds connection timeout

      this.conn.on('ready', async () => {
        clearTimeout(timeoutId);
        this.isConnecting = false;

        // In test mode, don't wait for su elevation during connection setup, as it
        // may cause JSON-RPC server initialization to hang. Instead, elevation will
        // be triggered on-demand when a command is executed.
        // In production, elevation during connection is desirable for robustness.
        if (this.sshConfig.suPassword && !process.env.SSH_MCP_TEST) {
          try {
            await this.ensureElevated();
          } catch (err) {
            // Do not reject the connection; just log the error. Subsequent commands
            // will either use the su shell if available or fall back to normal execution.
          }
        }

        resolve();
      });

      this.conn.on('error', (err: Error) => {
        clearTimeout(timeoutId);
        this.conn = null;
        this.clearSuSession(false);
        this.isConnecting = false;
        this.connectionPromise = null;
        reject(new McpError(ErrorCode.InternalError, `SSH connection error: ${err.message}`));
      });

      this.conn.on('end', () => {
        console.error('SSH connection ended');
        this.conn = null;
        this.clearSuSession(false);
        this.isConnecting = false;
        this.connectionPromise = null;
      });

      this.conn.on('close', () => {
        console.error('SSH connection closed');
        this.conn = null;
        this.clearSuSession(false);
        this.isConnecting = false;
        this.connectionPromise = null;
      });

      this.conn.connect(this.sshConfig);
    });

    return this.connectionPromise;
  }

  isConnected(): boolean {
    return this.conn !== null
      && !this.isConnecting
      && (this.conn as any)._sock
      && !(this.conn as any)._sock.destroyed;
  }

  getSudoPassword(): string | undefined {
    return this.sshConfig.sudoPassword;
  }

  getSuPassword(): string | undefined {
    return this.sshConfig.suPassword;
  }

  getSuShell(): ClientChannel | null {
    return this.suShell;
  }

  isElevatedSession(): boolean {
    return this.isElevated && this.suShell !== null && this.suPrompt !== null;
  }

  private clearSuSession(closeShell: boolean): void {
    const shell = this.suShell;
    this.suShell = null;
    this.suPrompt = null;
    this.isElevated = false;
    if (closeShell && shell) {
      try { shell.end(); } catch (e) { /* ignore */ }
    }
  }

  executeInSuShell(command: string, timeout: number): Promise<string> {
    const execution = this.suExecutionQueue.then(() => this.runSuCommand(command, timeout));
    this.suExecutionQueue = execution.then(() => undefined, () => undefined);
    return execution;
  }

  private runSuCommand(command: string, timeout: number): Promise<string> {
    const shell = this.suShell;
    const prompt = this.suPrompt;
    if (!this.isElevated || !shell || !prompt) {
      throw new McpError(ErrorCode.InternalError, 'su shell is not available');
    }

    return new Promise((resolve, reject) => {
      let buffer = '';
      let settled = false;
      let timeoutId: NodeJS.Timeout;

      const cleanup = () => {
        clearTimeout(timeoutId);
        shell.removeListener('data', dataHandler);
        shell.removeListener('close', closeHandler);
        shell.removeListener('error', errorHandler);
      };

      const rejectExecution = (error: McpError, invalidateShell: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (invalidateShell && this.suShell === shell) {
          this.clearSuSession(true);
        }
        reject(error);
      };

      const dataHandler = (data: Buffer) => {
        buffer += data.toString();
        const promptIndex = buffer.indexOf(prompt);
        if (promptIndex === -1 || settled) return;

        settled = true;
        cleanup();
        resolve(buffer.slice(0, promptIndex));
      };

      const closeHandler = () => {
        if (this.suShell === shell) {
          this.clearSuSession(false);
        }
        rejectExecution(new McpError(ErrorCode.InternalError, 'su shell closed during command execution'), false);
      };

      const errorHandler = (error: Error) => {
        rejectExecution(new McpError(ErrorCode.InternalError, `su shell error: ${error.message}`), true);
      };

      timeoutId = setTimeout(() => {
        rejectExecution(
          new McpError(ErrorCode.InternalError, `Command execution timed out after ${timeout}ms`),
          true,
        );
      }, timeout);

      shell.on('data', dataHandler);
      shell.once('close', closeHandler);
      shell.once('error', errorHandler);

      try {
        shell.write(command + '\n');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        rejectExecution(new McpError(ErrorCode.InternalError, `Failed to write to su shell: ${message}`), true);
      }
    });
  }

  async setSuPassword(pwd?: string): Promise<void> {
    this.sshConfig.suPassword = pwd;
    if (pwd) {
      try {
        await this.ensureElevated();
      } catch (err) {
        console.error('setSuPassword: failed to elevate to su shell:', err);
      }
    } else {
      // If clearing suPassword, drop any existing suShell
      this.clearSuSession(true);
    }
  }

  async ensureElevated(): Promise<void> {
    if (this.isElevated && this.suShell && this.suPrompt) return;
    if (!this.sshConfig.suPassword) return;
    if (this.suPromise) return this.suPromise;

    this.suPromise = new Promise((resolve, reject) => {
      const conn = this.getConnection();
      const promptId = randomUUID();
      const prompt = `__SSH_MCP_PROMPT_${promptId}__`;
      let stream: ClientChannel | null = null;
      let onData: ((data: Buffer) => void) | null = null;
      let settled = false;

      const cleanup = (closeStream: boolean) => {
        if (stream && onData) stream.removeListener('data', onData);
        if (closeStream && stream) {
          try { stream.end(); } catch (e) { /* ignore */ }
        }
      };

      const rejectElevation = (error: McpError, closeStream: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        cleanup(closeStream);
        this.suPromise = null;
        reject(error);
      };

      const timeoutId = setTimeout(() => {
        rejectElevation(new McpError(ErrorCode.InternalError, 'su elevation timed out'), true);
      }, 10000);

      conn.shell({ term: 'xterm', cols: 80, rows: 24 }, (error: Error | undefined, channel: ClientChannel) => {
        if (settled) {
          if (channel) {
            try { channel.end(); } catch (e) { /* ignore */ }
          }
          return;
        }
        if (error) {
          rejectElevation(
            new McpError(ErrorCode.InternalError, `Failed to start interactive shell for su: ${error.message}`),
            false,
          );
          return;
        }

        stream = channel;
        let buffer = '';
        let passwordSent = false;
        let promptConfigurationSent = false;

        onData = (data: Buffer) => {
          if (settled) return;
          buffer += data.toString();

          if (/authentication failure|incorrect password|su: .*failed|su: failure/i.test(buffer)) {
            rejectElevation(new McpError(ErrorCode.InternalError, 'su authentication failed'), true);
            return;
          }

          if (!passwordSent && /password[: ]/i.test(buffer)) {
            passwordSent = true;
            buffer = '';
            try {
              channel.write(this.sshConfig.suPassword + '\n');
            } catch (writeError) {
              const message = writeError instanceof Error ? writeError.message : String(writeError);
              rejectElevation(new McpError(ErrorCode.InternalError, `Failed to send su password: ${message}`), true);
            }
            return;
          }

          if (!promptConfigurationSent && /#/.test(buffer)) {
            promptConfigurationSent = true;
            buffer = '';
            try {
              channel.write(`stty -echo && PS1=$(printf '__SSH_MCP_PROMPT_%s__' '${promptId}')\n`);
            } catch (writeError) {
              const message = writeError instanceof Error ? writeError.message : String(writeError);
              rejectElevation(new McpError(ErrorCode.InternalError, `Failed to configure su shell: ${message}`), true);
            }
            return;
          }

          if (promptConfigurationSent && buffer.includes(prompt)) {
            settled = true;
            clearTimeout(timeoutId);
            cleanup(false);
            this.suShell = channel;
            this.suPrompt = prompt;
            this.isElevated = true;
            this.suPromise = null;
            resolve();
          }
        };

        channel.on('data', onData);
        channel.on('close', () => {
          if (this.suShell === channel) {
            this.clearSuSession(false);
          }
          if (!settled) {
            rejectElevation(
              new McpError(ErrorCode.InternalError, 'su shell closed before elevation completed'),
              false,
            );
          }
        });

        try {
          channel.write('su -\n');
        } catch (writeError) {
          const message = writeError instanceof Error ? writeError.message : String(writeError);
          rejectElevation(new McpError(ErrorCode.InternalError, `Failed to start su: ${message}`), true);
        }
      });
    });

    return this.suPromise;
  }

  async ensureConnected(): Promise<void> {
    if (!this.isConnected()) {
      await this.connect();
    }
  }

  getConnection(): Client {
    if (!this.conn) {
      throw new McpError(ErrorCode.InternalError, 'SSH connection not established');
    }
    return this.conn;
  }

  close(): void {
    this.clearSuSession(true);
    if (this.conn) {
      this.conn.end();
      this.conn = null;
    }
  }
}

let connectionManager: SSHConnectionManager | null = null;
let connectionManagerPromise: Promise<SSHConnectionManager> | null = null;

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
  async ({ command, description }) => {
    // Sanitize command input
    const sanitizedCommand = sanitizeCommand(command);

    try {
      const manager = await getConnectionManager();
      await manager.ensureConnected();

      if (manager.getSuPassword()) {
        try {
          await Promise.race([
            manager.ensureElevated(),
            (async () => {
              await new Promise(resolve => setTimeout(resolve, 5000));
              throw new Error('Elevation timeout');
            })()
          ]);
        } catch {
          // Fall back to the non-elevated connection if elevation fails.
        }
      }

      const commandWithDescription = description
        ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
        : sanitizedCommand;

      return await execSshCommandWithConnection(manager, commandWithDescription);
    } catch (err: any) {
      // Wrap unexpected errors
      if (err instanceof McpError) throw err;
      throw new McpError(ErrorCode.InternalError, `Unexpected error: ${err?.message || err}`);
    }
  }
);

// Expose sudo-exec tool unless explicitly disabled
if (!runtimeConfig.disableSudo) {
  server.tool(
    "sudo-exec",
    "Execute a shell command on the remote SSH server using sudo. Will use sudo password if provided, otherwise assumes passwordless sudo.",
    {
      command: z.string().describe("Shell command to execute with sudo on the remote SSH server"),
      description: z.string().optional().describe("Optional description of what this command will do"),
    },
    async ({ command, description }) => {
      const sanitizedCommand = sanitizeCommand(command);

      try {
        const manager = await getConnectionManager();
        await manager.ensureConnected();

        const commandWithDescription = description
          ? `${sanitizedCommand} # ${description.replace(/#/g, '\\#')}`
          : sanitizedCommand;

        if (manager.isElevatedSession()) {
          return await execSshCommandWithConnection(manager, commandWithDescription);
        }

        const execution = createSudoExecution(commandWithDescription, manager.getSudoPassword());
        return await execSshCommandWithConnection(manager, execution.command, execution.stdin);
      } catch (err: any) {
        if (err instanceof McpError) throw err;
        throw new McpError(ErrorCode.InternalError, `Unexpected error: ${err?.message || err}`);
      }
    }
  );
}

// New function that uses persistent connection
export async function execSshCommandWithConnection(manager: SSHConnectionManager, command: string, stdin?: string): Promise<{ [x: string]: unknown; content: ({ [x: string]: unknown; type: "text"; text: string; } | { [x: string]: unknown; type: "image"; data: string; mimeType: string; } | { [x: string]: unknown; type: "audio"; data: string; mimeType: string; } | { [x: string]: unknown; type: "resource"; resource: any; })[] }> {
  if (manager.isElevatedSession()) {
    const output = await manager.executeInSuShell(command, runtimeConfig.timeout);
    return {
      content: [{
        type: 'text',
        text: output,
      }],
    };
  }

  return new Promise((resolve, reject) => {
    let timeoutId: NodeJS.Timeout;
    let isResolved = false;
    const conn = manager.getConnection();

    timeoutId = setTimeout(() => {
      if (!isResolved) {
        isResolved = true;
        reject(new McpError(ErrorCode.InternalError, `Command execution timed out after ${runtimeConfig.timeout}ms`));
      }
    }, runtimeConfig.timeout);

    // Independent exec channels remain concurrent when no persistent su shell is active.
    conn.exec(command, (err: Error | undefined, stream: ClientChannel) => {
      if (err) {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timeoutId);
          reject(new McpError(ErrorCode.InternalError, `SSH exec error: ${err.message}`));
        }
        return;
      }

      let stdout = '';
      let stderr = '';

      // If stdin provided (e.g., sudo password), write it
      if (stdin && stdin.length > 0) {
        try {
          stream.write(stdin);
        } catch (e) {
          console.error('Error writing to stdin:', e);
        }
      }
      try { stream.end(); } catch (e) { /* ignore */ }

      stream.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      stream.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      stream.on('close', (code: number) => {
        if (!isResolved) {
          isResolved = true;
          clearTimeout(timeoutId);
          if (stderr) {
            reject(new McpError(ErrorCode.InternalError, `Error (code ${code}):\n${stderr}`));
          } else {
            resolve({
              content: [{
                type: 'text',
                text: stdout,
              }],
            });
          }
        }
      });
    });
  });
}

// Keep the old function for backward compatibility (used in tests)
export async function execSshCommand(sshConfig: any, command: string, stdin?: string): Promise<{ [x: string]: unknown; content: ({ [x: string]: unknown; type: "text"; text: string; } | { [x: string]: unknown; type: "image"; data: string; mimeType: string; } | { [x: string]: unknown; type: "audio"; data: string; mimeType: string; } | { [x: string]: unknown; type: "resource"; resource: any; })[] }> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let timeoutId: NodeJS.Timeout;
    let isResolved = false;

    // Set up timeout
    timeoutId = setTimeout(() => {
      if (!isResolved) {
        isResolved = true;
        // Try to abort the running command before closing connection
        const abortTimeout = setTimeout(() => {
          // If abort command itself times out, force close connection
          conn.end();
        }, 5000); // 5 second timeout for abort command

        conn.exec('timeout 3s pkill -f \'' + escapeCommandForShell(command) + '\' 2>/dev/null || true', (connectionError: Error | undefined, abortStream: ClientChannel | undefined) => {
          void connectionError;
          if (abortStream) {
            abortStream.on('close', () => {
              clearTimeout(abortTimeout);
              conn.end();
            });
          } else {
            clearTimeout(abortTimeout);
            conn.end();
          }
        });
        reject(new McpError(ErrorCode.InternalError, `Command execution timed out after ${runtimeConfig.timeout}ms`));
      }
    }, runtimeConfig.timeout);

    conn.on('ready', () => {
      conn.exec(command, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          if (!isResolved) {
            isResolved = true;
            clearTimeout(timeoutId);
            reject(new McpError(ErrorCode.InternalError, `SSH exec error: ${err.message}`));
          }
          conn.end();
          return;
        }
        // If stdin provided, write it to the stream and end stdin
        if (stdin && stdin.length > 0) {
          try {
            stream.write(stdin);
          } catch (e) {
            // ignore
          }
        }
        try { stream.end(); } catch (e) { /* ignore */ }
        let stdout = '';
        let stderr = '';
        stream.on('close', (code: number) => {
          if (!isResolved) {
            isResolved = true;
            clearTimeout(timeoutId);
            conn.end();
            if (stderr) {
              reject(new McpError(ErrorCode.InternalError, `Error (code ${code}):\n${stderr}`));
            } else {
              resolve({
                content: [{
                  type: 'text',
                  text: stdout,
                }],
              });
            }
          }
        });
        stream.on('data', (data: Buffer) => {
          stdout += data.toString();
        });
        stream.stderr.on('data', (data: Buffer) => {
          stderr += data.toString();
        });
      });
    });
    conn.on('error', (err: Error) => {
      if (!isResolved) {
        isResolved = true;
        clearTimeout(timeoutId);
        reject(new McpError(ErrorCode.InternalError, `SSH connection error: ${err.message}`));
      }
    });
    conn.connect(sshConfig);
  });
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("SSH MCP Server running on stdio");

  // Handle graceful shutdown
  const cleanup = () => {
    console.error("Shutting down SSH MCP Server...");
    if (connectionManager) {
      connectionManager.close();
      connectionManager = null;
    }
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('exit', () => {
    if (connectionManager) {
      connectionManager.close();
    }
  });
}

// Initialize server in test mode for automated tests
if (isTestMode) {
  const transport = new StdioServerTransport();
  server.connect(transport).catch(error => {
    console.error("Fatal error connecting server:", error);
    process.exit(1);
  });
}
// Start server in CLI mode
else if (isCliEnabled) {
  main().catch((error) => {
    console.error("Fatal error in main():", error);
    if (connectionManager) {
      connectionManager.close();
    }
    process.exit(1);
  });
}
