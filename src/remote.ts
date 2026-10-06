import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { SSHConnectionManager, isRecoverable, waitFor } from './connection';
import { linuxControl } from './linux';
import { windowsControl } from './windows';
import { parseControlResponse, type ControlRequest, type ControlResponse } from './protocol';

export const defaultCleanupAge = 24 * 60 * 60 * 1000;

export interface RemoteOptions {
  stateDir?: string;
  cleanupAge?: number;
}

export interface SudoExecution {
  command: string;
  stdin?: string;
}

export function createSudoExecution(command: string, sudoPassword?: string): SudoExecution {
  const escapedCommand = command.replace(/'/g, "'\\''");
  if (!sudoPassword) return { command: `sudo -n sh -c '${escapedCommand}'` };
  return {
    command: `sudo -p "" -S sh -c '${escapedCommand}'`,
    stdin: `${sudoPassword}\n`,
  };
}

export interface ExecutionResult {
  stdout: string;
  stderr: string;
  code: number;
}

interface Task {
  id: string;
  command: string;
  input?: string;
  mode: 'exec' | 'su';
  stdout: Buffer[];
  stderr: Buffer[];
  stdoutOffset: number;
  stderrOffset: number;
}

class Deadline {
  private elapsed = 0;

  constructor(private readonly limit: number) {}

  private check(): void {
    if (this.limit > 0 && this.elapsed >= this.limit) throw this.error();
  }

  private error(): Error { return new Error(`Command execution timed out after ${this.limit}ms`); }

  async run<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    this.check();
    const timeout = this.limit > 0 ? AbortSignal.timeout(Math.max(1, Math.ceil(this.limit - this.elapsed))) : undefined;
    const attempt = timeout ? AbortSignal.any([signal, timeout]) : signal;
    const began = performance.now();
    try {
      const result = await operation(attempt);
      this.elapsed += performance.now() - began;
      this.check();
      return result;
    } catch (error) {
      if (timeout?.aborted && !signal.aborted) throw this.error();
      throw error;
    }
  }

  async pause(signal: AbortSignal): Promise<void> {
    await this.run(attempt => delay(100, undefined, { signal: attempt }), signal);
  }
}

export class RemoteSession {
  private id = randomUUID();
  get instanceId(): string { return this.id; }
  private platform: 'linux' | 'windows' | null = null;
  private directory?: string;
  private generation?: string;
  private initialization: Promise<void> | null = null;
  private sequence = 0;
  private suReady = false;
  private suInitialization: Promise<boolean> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private heartbeatPending = false;
  private cleanups = new Map<string, ControlRequest>();
  private cleanupPromise: Promise<void> | null = null;
  private disposed = false;
  private readonly cleanupAge: number;
  private readonly lifecycle = new AbortController();
  private readonly lifetime: AbortSignal;

  constructor(private readonly manager: SSHConnectionManager, private readonly options: RemoteOptions = {}) {
    this.cleanupAge = options.cleanupAge ?? defaultCleanupAge;
    this.lifetime = AbortSignal.any([manager.signal, this.lifecycle.signal]);
    this.lifetime.addEventListener('abort', this.onClose, { once: true });
  }

  private readonly onClose = () => { void this.dispose(); };

  isClosed(): boolean {
    return this.disposed || this.lifetime.aborted;
  }

  private request(action: ControlRequest['action'], fields: Partial<ControlRequest> = {}): ControlRequest {
    return {
      action, instanceId: this.instanceId, stateDir: this.options.stateDir,
      directory: this.directory, generation: this.generation, cleanupAge: this.cleanupAge,
      ...fields,
    };
  }

  private async control(request: ControlRequest, signal: AbortSignal, input?: string, password?: string, deadline?: Deadline): Promise<ControlResponse> {
    let backoff = 250;
    for (;;) {
      signal.throwIfAborted();
      try {
        await this.manager.ensureConnected(signal);
        const invocation = this.platform === 'windows' ? windowsControl(request, input) : { ...linuxControl(request), stdin: input };
        const run = (attempt: AbortSignal) => this.manager.run({ ...invocation, password }, attempt);
        const result = deadline ? await deadline.run(run, signal) : await run(signal);
        if (result.code !== 0) throw new Error(`Remote task controller failed (${result.code}): ${result.stderr.toString('utf8')}`);
        const response = parseControlResponse(result.stdout);
        if (response.phase === 'error') throw new Error(response.message || 'Remote task controller failed');
        return response;
      } catch (error) {
        signal.throwIfAborted();
        if (!isRecoverable(error)) throw error;
        await delay(backoff, undefined, { signal });
        backoff = Math.min(backoff * 2, 5000);
      }
    }
  }

  private async initialize(signal: AbortSignal): Promise<void> {
    if (!this.initialization) {
      // Shared preparation belongs to the session lifecycle, not one request's cancellation.
      const lifetime = this.lifetime;
      this.initialization = (async () => {
        if (this.directory) {
          const status = await this.control(this.request('heartbeat'), lifetime);
          if (status.phase === 'ready') return;
          // A collected idle instance or a new host boot needs fresh ownership, not replay of an old task.
          this.id = randomUUID();
          this.directory = undefined;
          this.generation = undefined;
          this.suReady = false;
        }
        if (!this.platform) {
          for (;;) {
            lifetime.throwIfAborted();
            try {
              await this.manager.ensureConnected(lifetime);
              const probe = await this.manager.run({ command: 'uname -s' }, lifetime);
              this.platform = probe.code === 0 && probe.stdout.toString().trim() === 'Linux' ? 'linux' : 'windows';
              break;
            } catch (error) {
              if (!isRecoverable(error)) throw error;
              await delay(250, undefined, { signal: lifetime });
            }
          }
        }
        const response = await this.control(this.request('init'), lifetime);
        lifetime.throwIfAborted();
        if (response.phase !== 'ready' || !response.directory || !response.generation) throw new Error('Remote task instance could not be initialized');
        this.directory = Buffer.from(response.directory, 'base64').toString('utf8');
        this.generation = response.generation;
        if (!this.heartbeat) {
          // The lease outlives TCP connections and protects idle instances from another client's collector.
          this.heartbeat = setInterval(() => {
            if (this.heartbeatPending || this.disposed) return;
            this.heartbeatPending = true;
            this.control(this.request('heartbeat'), lifetime).catch(() => {}).finally(() => {
              this.heartbeatPending = false;
              this.drainCleanups();
            });
          }, Math.max(100, Math.min(30000, this.cleanupAge > 0 ? this.cleanupAge / 3 : 30000)));
          this.heartbeat.unref();
        }
      })().finally(() => { this.initialization = null; });
    }
    await waitFor(this.initialization, signal);
  }

  private async ensureSu(signal: AbortSignal): Promise<boolean> {
    if (!this.manager.getSuPassword() || this.platform !== 'linux') return false;
    if (!this.suInitialization) {
      this.suInitialization = (async () => {
        const lifetime = this.lifetime;
        const deadline = new Deadline(15000);
        try {
          for (;;) {
            const response = await this.control(this.request('su'), lifetime, undefined, this.manager.getSuPassword(), deadline);
            if (response.phase === 'elevated') { this.suReady = true; return true; }
            if (response.phase === 'missing') throw new Error('Remote su instance disappeared');
            await deadline.pause(lifetime);
          }
        } catch (error) {
          lifetime.throwIfAborted();
          if (isRecoverable(error)) throw error;
          this.suReady = false;
          return false;
        }
      })().finally(() => { this.suInitialization = null; });
    }
    return waitFor(this.suInitialization, signal);
  }

  async execute(command: string, timeout: number, options: { stdin?: string; sudo?: boolean; signal?: AbortSignal } = {}): Promise<ExecutionResult> {
    if (this.isClosed()) throw new Error('Remote task session is closed');
    await this.manager.ensureConnected(options.signal);
    const signal = options.signal ? AbortSignal.any([this.lifetime, options.signal]) : this.lifetime;
    await this.initialize(signal);
    const elevated = await this.ensureSu(signal);
    const execution = options.sudo && !elevated
      ? createSudoExecution(command, this.manager.getSudoPassword())
      : { command, stdin: options.stdin };
    const task: Task = {
      id: `${String(++this.sequence).padStart(10, '0')}-${randomUUID()}`,
      command: execution.command, input: execution.stdin, mode: elevated ? 'su' : 'exec',
      stdout: [], stderr: [], stdoutOffset: 0, stderrOffset: 0,
    };
    const owner = this.request('query', { taskId: task.id });
    const start: ControlRequest = { ...owner, action: 'start', command: task.command, mode: task.mode, inputLength: Buffer.byteLength(task.input ?? '') };
    const deadline = new Deadline(timeout);
    try {
      let submitted;
      do {
        submitted = await this.control(start, signal, task.input, undefined, deadline);
        if (submitted.phase === 'input-needed') await deadline.pause(signal);
      } while (submitted.phase === 'input-needed');
      for (;;) {
        // Recovery keeps this task's identity and does not spend its connected execution deadline.
        const response = await this.control({ ...owner, stdoutOffset: task.stdoutOffset, stderrOffset: task.stderrOffset }, signal, undefined, undefined, deadline);
        if (response.phase === 'missing' || response.phase === 'unknown' || response.phase === 'cleaned') {
          console.error(`Remote task ${task.id} has no recoverable completion record (${response.phase}); command was not replayed`);
          throw new Error('Remote command completion could not be confirmed; command was not replayed');
        }
        const stdout = Buffer.from(response.stdout ?? '', 'base64');
        const stderr = Buffer.from(response.stderr ?? '', 'base64');
        if (stdout.length) { task.stdout.push(stdout); task.stdoutOffset += stdout.length; }
        if (stderr.length) { task.stderr.push(stderr); task.stderrOffset += stderr.length; }
        if (response.phase === 'finished' && task.stdoutOffset >= (response.stdoutSize ?? 0) && task.stderrOffset >= (response.stderrSize ?? 0)) {
          const result = {
            stdout: Buffer.concat(task.stdout).toString('utf8'),
            stderr: Buffer.concat(task.stderr).toString('utf8'),
            code: response.code!,
          };
          this.cleanups.set(task.id, { ...owner, action: 'clean' });
          // A cleanup outage must not turn a collected command result into a failed command or a replay.
          await this.cleanupOnce(task.id);
          this.drainCleanups();
          return result;
        }
        if (response.phase === 'queued' && task.mode === 'exec') await this.control(start, signal, task.input, undefined, deadline);
        const more = task.stdoutOffset < (response.stdoutSize ?? 0) || task.stderrOffset < (response.stderrSize ?? 0);
        if (!more) await deadline.pause(signal);
      }
    } catch (error) {
      // A canceled waiter still owns cleanup of its eventual result, but must never submit the command again.
      this.cleanups.set(task.id, { ...owner, stdoutOffset: Number.MAX_SAFE_INTEGER, stderrOffset: Number.MAX_SAFE_INTEGER });
      this.drainCleanups();
      throw error;
    }
  }

  private async cleanupOnce(taskId: string): Promise<void> {
    try {
      const signal = AbortSignal.any([this.manager.signal, AbortSignal.timeout(5000)]);
      const request = this.cleanups.get(taskId)!;
      const invocation = this.platform === 'windows' ? windowsControl(request) : linuxControl(request);
      const result = await this.manager.run(invocation, signal);
      const response = parseControlResponse(result.stdout);
      if (result.code === 0 && (response.phase === 'cleaned' || response.phase === 'missing')) this.cleanups.delete(taskId);
    } catch {
      // Result delivery is complete. Keep only this ID in memory and retry cleanup independently.
    }
  }

  private drainCleanups(): void {
    if (this.cleanupPromise || !this.cleanups.size || this.disposed) return;
    const lifetime = this.lifetime;
    this.cleanupPromise = (async () => {
      for (const [taskId, request] of this.cleanups) {
        const response = await this.control(request, lifetime);
        if (request.action === 'query') {
          if (response.phase === 'queued' || response.phase === 'running') continue;
          if (response.phase === 'missing' && (await this.control({ ...request, action: 'heartbeat' }, lifetime)).phase === 'ready') continue;
          if (response.phase === 'finished') {
            const cleanup = { ...request, action: 'clean' as const };
            this.cleanups.set(taskId, cleanup);
            await this.control(cleanup, lifetime);
          }
        }
        this.cleanups.delete(taskId);
      }
    })().catch(() => {}).finally(() => { this.cleanupPromise = null; });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.removeEventListener('abort', this.onClose);
    this.lifecycle.abort();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (!this.directory || !this.manager.isConnected()) return;
    const signal = AbortSignal.any([this.manager.signal, AbortSignal.timeout(5000)]);
    try {
      for (const request of this.cleanups.values()) await this.control(request, signal);
      for (;;) {
        const response = await this.control(this.request('stop'), signal);
        if (response.phase === 'missing' || !this.suReady) break;
        await delay(100, undefined, { signal });
      }
    } catch {
      // A disconnected or running instance remains observable until the next collector can reclaim it.
    }
  }
}
