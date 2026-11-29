import { Client } from 'ssh2';
import { setTimeout as delay } from 'timers/promises';
import type { Socket } from 'net';
import type { ClientChannel, ConnectConfig, SFTPWrapper } from 'ssh2';
import type { ControlCommand } from './protocol';

type ClientWithSocket = Client & { _sock?: Socket };

export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  suPassword?: string;
  sudoPassword?: string;
}

const KEEPALIVE_INTERVAL_MS = 10_000;
const KEEPALIVE_COUNT_MAX = 3;
const INITIAL_RETRY_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 5_000;
const RECOVERABLE_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  'ENETDOWN',
  'ENETUNREACH',
  'ETIMEDOUT',
]);
// decision: use capped exponential backoff; not a fixed retry delay because an outage should not cause a rapid stream of connection attempts.
// revisit when connection-attempt pressure is observable under sustained outages.

export class SSHTransportError extends Error {
  readonly code?: string;

  constructor(message = 'SSH transport was interrupted', code?: string) {
    super(message);
    this.name = 'SSHTransportError';
    this.code = code;
  }
}

export function isRecoverable(error: unknown): boolean {
  if (error instanceof SSHTransportError) return true;
  if (!error || typeof error !== 'object') return false;

  const candidate = error as { code?: unknown; level?: unknown; message?: unknown; fatal?: unknown };
  if (typeof candidate.code === 'string' && RECOVERABLE_CODES.has(candidate.code)) return true;
  if (candidate.level === 'client-timeout') return true;
  if (candidate.message === 'No response from server') return true;
  if (candidate.message === 'Connection lost before handshake') return true;
  return false;
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function createTransportError(error: unknown, fallback = 'SSH transport was interrupted'): SSHTransportError {
  return error instanceof SSHTransportError ? error : new SSHTransportError(error ? errorMessage(error) : fallback, errorCode(error));
}

export function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { cleanup(); resolve(value); },
      error => { cleanup(); reject(error); },
    );
  });
}

function connectionOptions(config: SSHConfig): ConnectConfig {
  return {
    host: config.host,
    port: config.port,
    username: config.username,
    password: config.password,
    privateKey: config.privateKey,
    passphrase: config.passphrase,
    keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: KEEPALIVE_COUNT_MAX,
  };
}

export class SSHConnectionManager {
  private conn: Client | null = null;
  private connectedClient: Client | null = null;
  private connectionPromise: Promise<void> | null = null;
  private generation = 0;
  private lifecycleController = new AbortController();
  private closed = false;

  constructor(private readonly sshConfig: SSHConfig) {}

  get signal(): AbortSignal {
    return this.lifecycleController.signal;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    const lifecycleSignal = this.startLifecycleIfClosed();
    if (signal?.aborted) throw abortError();
    if (lifecycleSignal.aborted) throw abortError();

    if (this.isConnected()) return;

    let sharedConnection = this.connectionPromise;
    if (!sharedConnection) {
      const generation = this.generation;
      sharedConnection = this.recoverConnection(generation, lifecycleSignal).finally(() => {
        if (this.connectionPromise === sharedConnection) this.connectionPromise = null;
      });
      this.connectionPromise = sharedConnection;
      void sharedConnection.catch(() => {});
    }

    return waitFor(sharedConnection, signal ? AbortSignal.any([signal, lifecycleSignal]) : lifecycleSignal);
  }

  async ensureConnected(signal?: AbortSignal): Promise<void> {
    if (this.isConnected()) {
      if (signal?.aborted) throw abortError();
      if (this.signal.aborted) throw abortError();
      return;
    }
    return this.connect(signal);
  }

  getConnection(): Client {
    if (!this.conn) throw new Error('SSH connection not established');
    return this.conn;
  }

  getSuPassword(): string | undefined {
    return this.sshConfig.suPassword;
  }

  getSudoPassword(): string | undefined {
    return this.sshConfig.sudoPassword;
  }

  isConnected(): boolean {
    if (!this.conn || this.connectedClient !== this.conn) return false;
    const socket = (this.conn as ClientWithSocket)._sock;
    return socket !== undefined && socket.destroyed !== true && socket.writable !== false;
  }

  async run(control: ControlCommand, signal?: AbortSignal): Promise<{ stdout: Buffer; stderr: Buffer; code: number }> {
    const operationSignal = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
    if (operationSignal.aborted) throw abortError();
    if (typeof control.command !== 'string') throw new Error('SSH control command must be a string');
    const connection = this.conn;
    if (!connection || !this.isConnected()) {
      throw new SSHTransportError('SSH connection is not available');
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let stream: ClientChannel | null = null;
      let exitCode: number | null = null;
      let exitSignal: string | undefined;
      let passwordSent = false;
      let promptTail = '';
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];

      const cleanup = () => {
        operationSignal.removeEventListener('abort', onAbort);
        connection.removeListener('error', onConnectionError);
        connection.removeListener('end', onConnectionEnd);
        connection.removeListener('close', onConnectionClose);
        if (stream) {
          stream.removeListener('data', onStdout);
          stream.removeListener('error', onStreamError);
          stream.removeListener('close', onStreamClose);
          stream.removeListener('exit', onExit);
          stream.stderr.removeListener('data', onStderr);
          stream.stderr.removeListener('error', onStreamError);
        }
      };

      const rejectOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const failTransport = (error: unknown, fallback?: string) => {
        rejectOnce(createTransportError(error, fallback));
      };

      const onAbort = () => {
        if (stream) {
          try { stream.close(); } catch { /* channel may already be closed */ }
        }
        rejectOnce(abortError());
      };

      const onConnectionError = (error: Error) => failTransport(error);
      const onConnectionEnd = () => failTransport(undefined, 'SSH connection ended during command execution');
      const onConnectionClose = () => failTransport(undefined, 'SSH connection closed during command execution');
      const onStreamError = (error: Error) => failTransport(error);
      // Output EOF may precede exit-status. Only channel close without status or a transport event proves interruption.
      const onStreamClose = () => {
        if (exitCode === null && exitSignal === undefined) {
          failTransport(undefined, 'SSH command channel closed before an exit status was received');
          return;
        }

        const code = exitCode ?? signalExitCode(exitSignal);
        settled = true;
        cleanup();
        resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), code });
      };
      const onExit = (code: number | null, signalName?: string) => {
        exitCode = typeof code === 'number' ? code : null;
        exitSignal = typeof signalName === 'string' ? signalName : undefined;
      };
      const onStdout = (data: Buffer | string) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        stdout.push(chunk);
        detectPasswordPrompt(chunk);
      };
      const onStderr = (data: Buffer | string) => {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        stderr.push(chunk);
        detectPasswordPrompt(chunk);
      };

      const sendCommandInput = () => {
        if (!stream || settled || passwordSent) return;
        try {
          if (control.stdin !== undefined) stream.write(control.stdin);
          stream.end();
        } catch (error) {
          failCommandError(error);
        }
      };

      const sendPassword = () => {
        if (!stream || settled || passwordSent || control.password === undefined) return;
        passwordSent = true;
        try {
          stream.write(`${control.password}\n`);
          if (control.stdin !== undefined) stream.write(control.stdin);
          stream.end();
        } catch (error) {
          failCommandError(error);
        }
      };

      const detectPasswordPrompt = (chunk: Buffer) => {
        if (control.password === undefined || passwordSent || settled) return;
        promptTail = (promptTail + chunk.toString('utf8')).slice(-512);
        if (/\bpassword(?:\s+for\b[^:]*)?\s*:\s*$/i.test(promptTail)) sendPassword();
      };

      const failCommandError = (error: unknown) => {
        if (isRecoverable(error) || !this.isConnected() || this.conn !== connection) {
          failTransport(error);
        } else {
          rejectOnce(asError(error));
        }
      };

      operationSignal.addEventListener('abort', onAbort, { once: true });
      connection.on('error', onConnectionError);
      connection.once('end', onConnectionEnd);
      connection.once('close', onConnectionClose);

      try {
        connection.exec(control.command, {
          pty: control.pty === true || control.password !== undefined ? { term: 'xterm', cols: 80, rows: 24, width: 640, height: 480 } : false,
        }, (error: Error | undefined, commandStream: ClientChannel) => {
          if (settled) {
            if (commandStream) {
              try { commandStream.close(); } catch { /* channel may already be closed */ }
            }
            return;
          }
          if (error) {
            failCommandError(error);
            return;
          }
          if (!commandStream) {
            failCommandError(new Error('SSH exec returned no command channel'));
            return;
          }

          stream = commandStream;
          // decision: disable Duplex auto-destruction at the ssh2 1.17 boundary; not equate output EOF with channel close because exit-status may arrive later.
          // revisit when ssh2 exposes this option or preserves late exit-status after stdin and output EOF.
          const states = stream as ClientChannel & { _readableState: { autoDestroy: boolean }; _writableState: { autoDestroy: boolean } };
          states._readableState.autoDestroy = false;
          states._writableState.autoDestroy = false;
          stream.on('data', onStdout);
          stream.on('error', onStreamError);
          stream.once('close', onStreamClose);
          stream.once('exit', onExit);
          stream.stderr.on('data', onStderr);
          stream.stderr.on('error', onStreamError);

          // decision: defer explicit stdin until a supplied password prompt is answered; not write it immediately because an interactive command could consume it as the credential.
          if (control.password === undefined) sendCommandInput();
        });
      } catch (error) {
        failCommandError(error);
      }
    });
  }

  async sftp(signal?: AbortSignal): Promise<SFTPWrapper> {
    const operationSignal = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
    if (operationSignal.aborted) throw abortError();
    const connection = this.conn;
    if (!connection || !this.isConnected()) {
      throw new SSHTransportError('SSH connection is not available');
    }

    return await new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        operationSignal.removeEventListener('abort', onAbort);
        connection.removeListener('error', onConnectionError);
        connection.removeListener('end', onConnectionEnd);
        connection.removeListener('close', onConnectionClose);
      };
      const rejectOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => rejectOnce(abortError());
      const onConnectionError = (error: Error) => rejectOnce(createTransportError(error));
      const onConnectionEnd = () => rejectOnce(new SSHTransportError('SSH connection ended while opening SFTP'));
      const onConnectionClose = () => rejectOnce(new SSHTransportError('SSH connection closed while opening SFTP'));

      operationSignal.addEventListener('abort', onAbort, { once: true });
      connection.on('error', onConnectionError);
      connection.once('end', onConnectionEnd);
      connection.once('close', onConnectionClose);

      try {
        connection.sftp((error: Error | undefined, sftp: SFTPWrapper) => {
          if (settled) {
            if (sftp) {
              try { sftp.end(); } catch { /* channel may already be closed */ }
            }
            return;
          }
          if (error) {
            rejectOnce(isRecoverable(error) || !this.isConnected() || this.conn !== connection ? createTransportError(error) : asError(error));
            return;
          }
          // Request callbacks carry SFTP failures; a fatal protocol event also fails every pending request.
          sftp.on('error', (sftpError: Error) => console.error(`SFTP channel error: ${sftpError.message}`));
          settled = true;
          cleanup();
          resolve(sftp);
        });
      } catch (error) {
        rejectOnce(isRecoverable(error) || !this.isConnected() ? createTransportError(error) : asError(error));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    const connection = this.conn;
    this.conn = null;
    this.connectedClient = null;
    this.connectionPromise = null;
    this.lifecycleController.abort();

    if (connection) {
      try { connection.destroy(); } catch {
        try { connection.end(); } catch { /* connection may already be closed */ }
      }
    }
  }

  private startLifecycleIfClosed(): AbortSignal {
    if (this.closed) {
      this.closed = false;
      this.generation += 1;
      this.lifecycleController = new AbortController();
    }
    return this.lifecycleController.signal;
  }

  private async recoverConnection(generation: number, lifecycleSignal: AbortSignal): Promise<void> {
    let retryDelay = INITIAL_RETRY_DELAY_MS;

    while (!lifecycleSignal.aborted && generation === this.generation) {
      try {
        await this.connectOnce(generation, lifecycleSignal);
        return;
      } catch (error) {
        if (lifecycleSignal.aborted || generation !== this.generation) throw abortError();
        if (!isRecoverable(error)) throw error;
        await delay(retryDelay, undefined, { signal: lifecycleSignal });
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
      }
    }

    throw abortError();
  }

  private connectOnce(generation: number, lifecycleSignal: AbortSignal): Promise<void> {
    if (lifecycleSignal.aborted || generation !== this.generation) return Promise.reject(abortError());

    const client = new Client();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let ready = false;
      const isCurrent = () => this.conn === client && generation === this.generation;
      const clearCurrent = () => {
        if (!isCurrent()) return;
        this.conn = null;
        this.connectedClient = null;
      };
      const cleanupAttempt = () => {
        lifecycleSignal.removeEventListener('abort', onAbort);
      };
      const failAttempt = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanupAttempt();
        clearCurrent();
        try { client.destroy(); } catch { /* connection may already be closed */ }
        reject(asError(error));
      };
      const onAbort = () => failAttempt(abortError());
      const onReady = () => {
        if (settled || !isCurrent() || lifecycleSignal.aborted) return;
        settled = true;
        ready = true;
        this.connectedClient = client;
        cleanupAttempt();
        resolve();
      };
      const onError = (error: Error) => {
        if (!ready) {
          failAttempt(error);
          return;
        }
        clearCurrent();
      };
      const onEnd = () => {
        if (!ready) {
          failAttempt(new SSHTransportError('SSH connection ended before ready'));
          return;
        }
        clearCurrent();
        // decision: close a socket stalled after EOF; not use Client.destroy() because ssh2 skips it after EOF.
        // revisit when the supported Bun versions close sockets with queued writes on EOF, or ssh2 can destroy them directly.
        const socket = (client as ClientWithSocket)._sock;
        queueMicrotask(() => {
          if (socket && !socket.destroyed && socket.writableLength > 0) socket.destroy();
        });
      };
      const onClose = () => {
        if (!ready) {
          failAttempt(new SSHTransportError('SSH connection closed before ready'));
          return;
        }
        clearCurrent();
      };

      this.conn = client;
      this.connectedClient = null;
      lifecycleSignal.addEventListener('abort', onAbort, { once: true });
      client.once('ready', onReady);
      client.on('error', onError);
      client.once('end', onEnd);
      client.once('close', onClose);

      try {
        client.connect(connectionOptions(this.sshConfig));
      } catch (error) {
        failAttempt(error);
      }
    });
  }

}

function signalExitCode(signal?: string): number {
  if (!signal) return 1;
  const signalNumber: Record<string, number> = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGABRT: 6,
    SIGKILL: 9,
    SIGALRM: 14,
    SIGTERM: 15,
  };
  return 128 + (signalNumber[signal] ?? 1);
}
