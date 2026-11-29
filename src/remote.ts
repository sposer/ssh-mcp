import { randomUUID } from 'crypto';
import { resolve } from 'path';
import { StringDecoder } from 'string_decoder';
import { setTimeout as delay } from 'timers/promises';
import { SSHConnectionManager, isRecoverable, waitFor } from './connection';
import { linuxControl } from './linux';
import { windowsControl } from './windows';
import { parseControlResponse, type ControlRequest, type ControlResponse } from './protocol';
import { download, elevatedDownload, elevatedUpload, upload, type TransferProgress } from './transfer';

export const defaultCleanupAge = 24 * 60 * 60 * 1000;
export const defaultResultAge = 24 * 60 * 60 * 1000;

export interface RemoteOptions {
  stateDir?: string;
  cleanupAge?: number;
  resultAge?: number;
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

export interface RunningExecution {
  status: 'running';
  taskId: string;
  stdout: string;
  stderr: string;
}

export type ExecutionOutcome = ExecutionResult | RunningExecution;

export interface TransferRequest {
  direction: 'upload' | 'download';
  localPath: string;
  remotePath: string;
  sudo?: boolean;
}

export interface TransferResult {
  direction: 'upload' | 'download';
  bytes: number;
  path: string;
}

export interface RunningTransfer {
  status: 'running';
  taskId: string;
  direction: 'upload' | 'download';
  transferred: number;
  size?: number;
}

export type TransferOutcome = TransferResult | RunningTransfer;
export type TaskOutcome = ExecutionOutcome | TransferOutcome;

export function taskUnavailable(): Error {
  return new Error('Task is unavailable: already collected, expired, or from another MCP instance');
}

class TransferTask {
  readonly progress: TransferProgress = { transferred: 0 };
  done!: Promise<void>;
  result?: TransferResult;
  error?: unknown;
  readers = 0;

  constructor(readonly id: string, readonly direction: TransferRequest['direction'], public expiresAt: number) {}
}

class Task {
  owner?: ControlRequest;
  start?: ControlRequest;
  input?: string;
  ready!: Promise<void>;
  reading = Promise.resolve();
  readers = 0;
  stdoutOffset = 0;
  stderrOffset = 0;
  code?: number;
  error?: unknown;
  readonly lifecycle = new AbortController();
  private stdout: Buffer[] = [];
  private stderr: Buffer[] = [];
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');

  constructor(readonly id: string, public expiresAt: number) {}

  append(response: ControlResponse): void {
    const stdout = Buffer.from(response.stdout ?? '', 'base64');
    const stderr = Buffer.from(response.stderr ?? '', 'base64');
    if (stdout.length) { this.stdout.push(stdout); this.stdoutOffset += stdout.length; }
    if (stderr.length) { this.stderr.push(stderr); this.stderrOffset += stderr.length; }
    if (response.phase === 'finished' && this.stdoutOffset >= (response.stdoutSize ?? 0) && this.stderrOffset >= (response.stderrSize ?? 0)) {
      this.code = response.code!;
    }
  }

  output(): { stdout: string; stderr: string } {
    // Keep partial UTF-8 characters between waits without retaining previously delivered output.
    const decode = (decoder: StringDecoder, chunks: Buffer[]) => this.code === undefined
      ? decoder.write(Buffer.concat(chunks))
      : decoder.end(Buffer.concat(chunks));
    const output = { stdout: decode(this.stdoutDecoder, this.stdout), stderr: decode(this.stderrDecoder, this.stderr) };
    this.stdout = [];
    this.stderr = [];
    return output;
  }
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
  private readonly resultAge: number;
  private readonly tasks = new Map<string, Task>();
  private readonly transfers = new Map<string, TransferTask>();
  private readonly lifecycle = new AbortController();
  private readonly lifetime: AbortSignal;

  constructor(private readonly manager: SSHConnectionManager, private readonly options: RemoteOptions = {}) {
    this.cleanupAge = options.cleanupAge ?? defaultCleanupAge;
    this.resultAge = options.resultAge ?? defaultResultAge;
    this.lifetime = AbortSignal.any([manager.signal, this.lifecycle.signal]);
    if (this.lifetime.aborted) { this.disposed = true; return; }
    this.lifetime.addEventListener('abort', this.onClose, { once: true });
    this.heartbeat = setInterval(() => {
      for (const task of this.tasks.values()) {
        if (!task.readers && task.expiresAt <= Date.now()) this.releaseTask(task);
      }
      for (const task of this.transfers.values()) {
        if (!task.readers && task.expiresAt <= Date.now()) this.transfers.delete(task.id);
      }
      if (this.heartbeatPending || this.disposed || !this.directory) return;
      this.heartbeatPending = true;
      this.control(this.request('heartbeat'), this.lifetime).catch(() => {}).finally(() => {
        this.heartbeatPending = false;
        this.drainCleanups();
      });
    }, Math.max(100, Math.min(30000, this.resultAge, this.cleanupAge > 0 ? this.cleanupAge / 3 : 30000)));
    this.heartbeat.unref();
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

  private nextTaskId(): string {
    return `${String(++this.sequence).padStart(10, '0')}-${randomUUID()}`;
  }

  async execute(command: string, waitMs: number, options: { stdin?: string; sudo?: boolean; signal?: AbortSignal } = {}): Promise<ExecutionOutcome> {
    if (this.isClosed()) throw new Error('Remote task session is closed');
    options.signal?.throwIfAborted();
    const task = new Task(this.nextTaskId(), Date.now() + this.resultAge);
    this.tasks.set(task.id, task);
    // Submission belongs to the task: an expired or canceled waiter must not interrupt an uncertain start.
    task.ready = this.submit(task, command, options).catch(error => { task.error = error; });
    return this.waitExecution(task.id, waitMs, options.signal);
  }

  async transfer(request: TransferRequest, waitMs: number, signal?: AbortSignal): Promise<TransferOutcome> {
    if (this.isClosed()) throw new Error('Remote task session is closed');
    signal?.throwIfAborted();
    const task = new TransferTask(this.nextTaskId(), request.direction, Date.now() + this.resultAge);
    this.transfers.set(task.id, task);
    // The transfer belongs to the session: waiter cancellation and handle expiry end waiting, not copying.
    task.done = this.runTransfer(task, request).then(result => { task.result = result; }, error => { task.error = error; });
    return this.waitTransfer(task, waitMs, signal);
  }

  private async runTransfer(task: TransferTask, request: TransferRequest): Promise<TransferResult> {
    const signal = this.lifetime;
    const { direction, remotePath } = request;
    // Local paths belong to the MCP server host; reporting the absolute path shows where a relative path landed.
    const localPath = resolve(request.localPath);
    if (!request.sudo) {
      const bytes = direction === 'upload'
        ? await upload(this.manager, localPath, remotePath, task.progress, signal)
        : await download(this.manager, remotePath, localPath, task.progress, signal);
      return { direction, bytes, path: direction === 'upload' ? remotePath : localPath };
    }
    await this.initialize(signal);
    if (this.platform !== 'linux') throw new Error('sudo transfers require a Linux host');
    const elevation = {
      // The instance directory is private task state, removed with the instance when an uncertain copy leaves it behind.
      staging: `${this.directory}/transfer-${task.id}`,
      run: async (command: string) => {
        const outcome = await this.execute(command, 0, { sudo: true, signal });
        if ('status' in outcome) throw new Error('Elevated copy did not complete');
        return outcome;
      },
    };
    const result = direction === 'upload'
      ? await elevatedUpload(this.manager, localPath, remotePath, elevation, task.progress, signal)
      : await elevatedDownload(this.manager, remotePath, localPath, elevation, task.progress, signal);
    return { direction, ...result };
  }

  private async waitTransfer(task: TransferTask, waitMs: number, signal?: AbortSignal): Promise<TransferOutcome> {
    if (!task.readers && task.expiresAt <= Date.now()) {
      this.transfers.delete(task.id);
      throw taskUnavailable();
    }
    const window = new AbortController();
    const timer = waitMs > 0 ? setTimeout(() => window.abort(), waitMs) : undefined;
    const waiting = AbortSignal.any([this.lifetime, window.signal, ...(signal ? [signal] : [])]);
    task.readers += 1;
    task.expiresAt = Date.now() + this.resultAge;
    try {
      await waitFor(task.done, waiting);
      if (!this.transfers.delete(task.id)) throw new Error('Task is no longer available');
      if (task.error) throw task.error;
      return task.result!;
    } catch (error) {
      this.lifetime.throwIfAborted();
      signal?.throwIfAborted();
      if (window.signal.aborted && this.transfers.has(task.id)) {
        const { transferred, size } = task.progress;
        return { status: 'running', taskId: task.id, direction: task.direction, transferred, ...(size === undefined ? {} : { size }) };
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      task.readers -= 1;
      task.expiresAt = Date.now() + this.resultAge;
    }
  }

  private async submit(task: Task, command: string, options: { stdin?: string; sudo?: boolean }): Promise<void> {
    const signal = AbortSignal.any([this.lifetime, task.lifecycle.signal]);
    await this.initialize(signal);
    const elevated = await this.ensureSu(signal);
    signal.throwIfAborted();
    const execution = options.sudo && !elevated
      ? createSudoExecution(command, this.manager.getSudoPassword())
      : { command, stdin: options.stdin };
    task.input = execution.stdin;
    task.owner = this.request('query', { taskId: task.id });
    task.start = { ...task.owner, action: 'start', command: execution.command, mode: elevated ? 'su' : 'exec', inputLength: Buffer.byteLength(task.input ?? '') };
    for (;;) {
      const response = await this.control(task.start, signal, task.input);
      if (response.phase !== 'input-needed') return;
      await delay(100, undefined, { signal });
    }
  }

  owns(taskId: string): boolean {
    return this.tasks.has(taskId) || this.transfers.has(taskId);
  }

  async wait(taskId: string, waitMs: number, signal?: AbortSignal): Promise<TaskOutcome> {
    if (this.isClosed()) throw new Error('Remote task session is closed');
    const transfer = this.transfers.get(taskId);
    return transfer ? this.waitTransfer(transfer, waitMs, signal) : this.waitExecution(taskId, waitMs, signal);
  }

  private async waitExecution(taskId: string, waitMs: number, signal?: AbortSignal): Promise<ExecutionOutcome> {
    if (this.isClosed()) throw new Error('Remote task session is closed');
    const task = this.tasks.get(taskId);
    if (!task || (!task.readers && task.expiresAt <= Date.now())) {
      if (task) { this.releaseTask(task); this.drainCleanups(); }
      throw taskUnavailable();
    }
    const window = new AbortController();
    const timer = waitMs > 0 ? setTimeout(() => window.abort(), waitMs) : undefined;
    const waiting = AbortSignal.any([this.lifetime, window.signal, ...(signal ? [signal] : [])]);
    const previous = task.reading;
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    task.reading = previous.then(() => turn);
    task.readers += 1;
    task.expiresAt = Date.now() + this.resultAge;
    let acquired = false;
    try {
      await waitFor(previous, waiting);
      acquired = true;
      if (!this.tasks.has(task.id)) throw new Error('Task is no longer available');
      await waitFor(task.ready, waiting);
      if (task.error) throw task.error;
      for (;;) {
        const response = await this.control({ ...task.owner!, stdoutOffset: task.stdoutOffset, stderrOffset: task.stderrOffset }, waiting);
        if (response.phase === 'missing' || response.phase === 'unknown' || response.phase === 'cleaned') {
          console.error(`Remote task ${task.id} has no recoverable completion record (${response.phase}); command was not replayed`);
          throw new Error('Remote command completion could not be confirmed; command was not replayed');
        }
        task.append(response);
        if (task.code !== undefined) {
          const result = { ...task.output(), code: task.code };
          this.releaseTask(task);
          // Cleanup uses the remaining wait window and never changes the collected result.
          await this.cleanupOnce(task.id, waiting);
          this.drainCleanups();
          return result;
        }
        if (response.phase === 'queued' && task.start!.mode === 'exec') await this.control(task.start!, waiting, task.input);
        const more = task.stdoutOffset < (response.stdoutSize ?? 0) || task.stderrOffset < (response.stderrSize ?? 0);
        if (!more) await delay(100, undefined, { signal: waiting });
      }
    } catch (error) {
      this.lifetime.throwIfAborted();
      signal?.throwIfAborted();
      if (!this.tasks.has(task.id)) throw new Error('Task is no longer available');
      if (window.signal.aborted) {
        // decision: return a resumable task; not a timeout error because the remote command has not failed.
        // Only the active reader consumes output; queued waiters cannot steal another response's bytes.
        return { status: 'running', taskId, ...(acquired ? task.output() : { stdout: '', stderr: '' }) };
      }
      if (acquired) { this.releaseTask(task); this.drainCleanups(); }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      task.readers -= 1;
      task.expiresAt = Date.now() + this.resultAge;
      release();
    }
  }

  private releaseTask(task: Task): void {
    this.tasks.delete(task.id);
    task.lifecycle.abort();
    if (!task.owner) return;
    this.cleanups.set(task.id, task.code !== undefined
      ? { ...task.owner, action: 'clean' }
      : { ...task.owner, stdoutOffset: Number.MAX_SAFE_INTEGER, stderrOffset: Number.MAX_SAFE_INTEGER });
  }

  private async cleanupOnce(taskId: string, waiting?: AbortSignal): Promise<void> {
    try {
      const signal = AbortSignal.any([this.manager.signal, AbortSignal.timeout(5000), ...(waiting ? [waiting] : [])]);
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
          const missing = response.phase === 'missing' && (await this.control({ ...request, action: 'heartbeat' }, lifetime)).phase === 'ready';
          if (response.phase === 'finished' || missing) {
            // decision: retire missing tasks remotely; not drop local records because a delayed start must see the receipt.
            const cleanup = { ...request, action: 'clean' as const };
            this.cleanups.set(taskId, cleanup);
            const cleaned = await this.control(cleanup, lifetime);
            if (cleaned.phase === 'retained') { this.cleanups.set(taskId, request); continue; }
          }
        } else if (response.phase === 'retained') {
          this.cleanups.set(taskId, { ...request, action: 'query', stdoutOffset: Number.MAX_SAFE_INTEGER, stderrOffset: Number.MAX_SAFE_INTEGER });
          continue;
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
    this.tasks.clear();
    this.transfers.clear();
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
