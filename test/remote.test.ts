import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { SSHConnectionManager } from '../src/connection';
import { RemoteSession } from '../src/remote';
import { quoteShell, type ControlCommand, type ControlRequest, type ControlResponse } from '../src/protocol';
import { prepareLinuxSshFixture, startShellServer } from './ssh-fixture';
import { nativeTests } from './setup';

function nativeCommand(counter: string): string {
  if (process.platform !== 'win32') return `printf x >> ${quoteShell(counter)}; printf before; sleep 1; printf after`;
  const script = `$ProgressPreference='SilentlyContinue'; [IO.File]::AppendAllText('${counter.replace(/'/g, "''")}', 'x'); [Console]::Out.Write('before'); Start-Sleep -Milliseconds 1000; [Console]::Out.Write('after')`;
  return `powershell.exe -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

const liveLinux = nativeTests && Boolean(process.env.SSH_MCP_TEST_CONTAINER);
const liveConfig = {
  host: process.env.SSH_HOST || '127.0.0.1',
  port: Number(process.env.SSH_PORT || 2222),
  username: process.env.SSH_USER || 'test',
  password: process.env.SSH_PASSWORD || 'secret',
};

async function waitForCleanup(manager: SSHConnectionManager, directory: string): Promise<void> {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await manager.run({ command: `find ${quoteShell(directory)} -mindepth 1 -type d` });
    if (result.code === 0 && result.stdout.length === 0) return;
    await delay(100);
  }
  throw new Error('Abandoned task files were not collected after completion');
}

class ControllerFixture extends SSHConnectionManager {
  readonly requests: ControlRequest[] = [];
  readonly starts = new Set<string>();
  clean: (signal?: AbortSignal) => Promise<ControlResponse> = async () => ({ phase: 'cleaned' });
  respond: (request: ControlRequest, signal?: AbortSignal) => ControlResponse | Promise<ControlResponse> = request => ({ phase: request.action === 'start' ? 'queued' : 'running' });

  constructor() { super({ host: 'fixture', port: 22, username: 'test' }); }

  override async ensureConnected(signal?: AbortSignal): Promise<void> { signal?.throwIfAborted(); }
  override isConnected(): boolean { return true; }

  override async run(control: ControlCommand, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (control.command === 'uname -s') return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 1 };
    const { request } = JSON.parse(control.stdin!) as { request: ControlRequest };
    this.requests.push(request);
    let response: ControlResponse;
    if (request.action === 'init' || request.action === 'heartbeat') {
      response = { phase: 'ready', directory: Buffer.from('fixture/tasks').toString('base64'), generation: 'fixture' };
    } else if (request.action === 'clean') response = await this.clean(signal);
    else if (request.action === 'stop') response = { phase: 'missing' };
    else {
      if (request.action === 'start') this.starts.add(request.taskId!);
      response = await this.respond(request, signal);
    }
    return { stdout: Buffer.from(`SSH_MCP ${JSON.stringify(response)}\n`), stderr: Buffer.alloc(0), code: 0 };
  }
}

describe('RemoteSession continuation', () => {
  it('returns incremental output across UTF-8 page boundaries and cleans a collected nonzero result', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager);
    const output = Buffer.from('中'.repeat(700000) + '\nsame\nsame\n\u001b[31mred\u001b[0m\n');
    let visible = 65536;
    let finished = false;
    manager.respond = request => request.action === 'start' ? { phase: 'queued' } : {
      phase: finished ? 'finished' : 'running', code: finished ? 7 : undefined,
      stdout: output.subarray(request.stdoutOffset ?? 0, Math.min(visible, (request.stdoutOffset ?? 0) + 65536)).toString('base64'),
      stdoutSize: visible,
      stderr: request.stderrOffset ? '' : Buffer.from('warning\n').toString('base64'), stderrSize: 8,
    };
    try {
      const first = await session.execute('output', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      const idleQueries = manager.requests.filter(request => request.action === 'query').length;
      await delay(120);
      expect(manager.requests.filter(request => request.action === 'query')).toHaveLength(idleQueries);
      visible = output.length;
      finished = true;
      const last = await session.wait(first.taskId, 1000);
      expect(first.stdout + last.stdout).toBe(output.toString('utf8'));
      expect(first.stderr + last.stderr).toBe('warning\n');
      expect(last).toMatchObject({ code: 7 });
      expect(manager.starts.size).toBe(1);
      expect(manager.requests.filter(request => request.action === 'clean')).toHaveLength(1);
      await expect(session.wait(first.taskId, 10)).rejects.toThrow();
    } finally { await session.dispose(); manager.close(); }
  });

  it('returns a handle during lost-submission recovery and resumes the same task', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager);
    let lost = false;
    manager.respond = request => {
      if (request.action === 'start') {
        if (!lost) { lost = true; throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' }); }
        return { phase: 'queued' };
      }
      return { phase: 'finished', stdout: Buffer.from('done').toString('base64'), stdoutSize: 4, code: 0 };
    };
    try {
      const first = await session.execute('side effect', 20);
      if (!('taskId' in first)) throw new Error('Expected a recovery handle');
      expect(await session.wait(first.taskId, 1000)).toEqual({ stdout: 'done', stderr: '', code: 0 });
      expect(manager.starts.size).toBe(1);
      expect([...manager.starts]).toEqual([first.taskId]);
    } finally { await session.dispose(); manager.close(); }
  });

  it('keeps output after cancellation and serializes simultaneous waiters', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager);
    let finished = false;
    let visible = false;
    let blocking = true;
    let reached!: () => void;
    const blocked = new Promise<void>(resolve => { reached = resolve; });
    manager.respond = async (request, signal) => {
      if (request.action === 'start') return { phase: 'queued' };
      if (blocking && request.stdoutOffset === 8) {
        reached();
        await delay(10000, undefined, { signal });
      }
      return {
        phase: finished ? 'finished' : 'running', code: finished ? 0 : undefined,
        stdout: visible && !request.stdoutOffset ? Buffer.from('retained').toString('base64') : '', stdoutSize: visible ? 8 : 0,
      };
    };
    try {
      const first = await session.execute('output', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      visible = true;
      const controller = new AbortController();
      const canceled = session.wait(first.taskId, 1000, controller.signal);
      const observed = canceled.catch(error => error);
      await blocked;
      controller.abort();
      expect((await observed).name).toBe('AbortError');
      blocking = false;
      const waits = [session.wait(first.taskId, 30), session.wait(first.taskId, 10)];
      const chunks = await Promise.all(waits);
      expect(chunks.every(chunk => 'taskId' in chunk && chunk.taskId === first.taskId)).toBe(true);
      finished = true;
      const last = await session.wait(first.taskId, 1000);
      expect([first, ...chunks, last].map(chunk => chunk.stdout).join('')).toBe('retained');
      expect(last).toMatchObject({ code: 0 });
    } finally { await session.dispose(); manager.close(); }
  });

  it('does not return a stale handle to a queued waiter after another caller collects the result', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager);
    let release!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    let collecting: ReturnType<RemoteSession['wait']> | undefined;
    try {
      const first = await session.execute('command', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      manager.respond = () => ({ phase: 'finished', code: 0 });
      manager.clean = async () => { await cleanup; return { phase: 'cleaned' }; };
      collecting = session.wait(first.taskId, 1000);
      await expect(session.wait(first.taskId, 10)).rejects.toThrow();
      release();
      expect(await collecting).toEqual({ stdout: '', stderr: '', code: 0 });
      expect(manager.requests.filter(request => request.action === 'clean')).toHaveLength(1);
    } finally { release(); await collecting?.catch(() => {}); await session.dispose(); manager.close(); }
  });

  it('retires an expired submission that never created a remote task without polling it forever', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager, { resultAge: 100 });
    manager.respond = async (request, signal) => {
      if (request.action === 'start') await delay(10000, undefined, { signal });
      return { phase: 'missing' };
    };
    try {
      const first = await session.execute('unsubmitted', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      await delay(320);
      expect(manager.requests.filter(request => request.action === 'clean')).toHaveLength(1);
      const queries = manager.requests.filter(request => request.action === 'query').length;
      await delay(220);
      expect(manager.requests.filter(request => request.action === 'query')).toHaveLength(queries);
      await expect(session.wait(first.taskId, 10)).rejects.toThrow();
    } finally { await session.dispose(); manager.close(); }
  });

  it('keeps cleanup ownership when an expired submission starts between query and clean', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager, { resultAge: 100 });
    let phase: ControlResponse['phase'] = 'missing';
    manager.respond = async (request, signal) => {
      if (request.action === 'start') await delay(10000, undefined, { signal });
      return { phase, code: phase === 'finished' ? 0 : undefined };
    };
    manager.clean = async () => {
      if (phase === 'missing') { phase = 'running'; return { phase: 'retained' }; }
      return { phase: 'cleaned' };
    };
    try {
      const first = await session.execute('late start', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      await delay(320);
      expect(manager.requests.filter(request => request.action === 'clean')).toHaveLength(1);
      phase = 'finished';
      const end = Date.now() + 1000;
      while (manager.requests.filter(request => request.action === 'clean').length < 2) {
        if (Date.now() >= end) throw new Error('Late-started task was not cleaned');
        await delay(20);
      }
      expect(manager.starts.size).toBe(1);
    } finally { await session.dispose(); manager.close(); }
  });

  it('keeps a collected command successful when cleanup fails and retries cleanup separately', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager);
    let cleanups = 0;
    manager.respond = request => request.action === 'start' ? { phase: 'queued' } : { phase: 'finished', code: 0 };
    manager.clean = async () => {
      if (++cleanups === 1) throw new Error('cleanup unavailable');
      return { phase: 'cleaned' };
    };
    try {
      expect(await session.execute('success', 1000)).toEqual({ stdout: '', stderr: '', code: 0 });
      expect(cleanups).toBe(2);
      expect(manager.starts.size).toBe(1);
    } finally { await session.dispose(); manager.close(); }
  });

  it('expires uncollected handles and cleans only after the remote command finishes', async () => {
    const manager = new ControllerFixture();
    const session = new RemoteSession(manager, { resultAge: 100 });
    let finished = false;
    manager.respond = request => request.action === 'start' ? { phase: 'queued' } : { phase: finished ? 'finished' : 'running', code: finished ? 0 : undefined };
    try {
      const first = await session.execute('long running', 20);
      if (!('taskId' in first)) throw new Error('Expected a running task');
      await delay(220);
      await expect(session.wait(first.taskId, 10)).rejects.toThrow();
      expect(manager.requests.filter(request => request.action === 'clean')).toHaveLength(0);
      finished = true;
      const end = Date.now() + 1000;
      while (!manager.requests.some(request => request.action === 'clean')) {
        if (Date.now() >= end) throw new Error('Expired result was not cleaned');
        await delay(20);
      }
      expect(manager.starts.size).toBe(1);
    } finally { await session.dispose(); manager.close(); }
  });
});

describe.skipIf(!nativeTests)('RemoteSession execution recovery', () => {
  beforeAll(() => {
    if (liveLinux) prepareLinuxSshFixture(process.env.SSH_MCP_TEST_CONTAINER!, liveConfig.username);
  });

  it('recovers a lost submission response without repeating the business command and cleans collected files', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ssh-mcp-remote-'));
    const counter = join(home, 'counter');
    const stateDir = join(home, 'tasks');
    let lostResponse = false;
    let connections = 0;
    const server = await startShellServer({
      home,
      onConnection: () => { connections += 1; },
      disconnect: response => {
        if (lostResponse || !response.includes('"phase":"queued"')) return false;
        lostResponse = true;
        return true;
      },
    });
    const manager = new SSHConnectionManager({ host: '127.0.0.1', port: server.port, username: 'test', password: 'test' });
    const session = new RemoteSession(manager, { stateDir });
    try {
      expect(await session.execute(nativeCommand(counter), 30000)).toEqual({ stdout: 'beforeafter', stderr: '', code: 0 });
      expect(lostResponse).toBe(true);
      expect(connections).toBe(2);
      expect(await readFile(counter, 'utf8')).toBe('x');
      const entries = await readdir(join(stateDir, session.instanceId), { withFileTypes: true });
      expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
    } finally {
      await session.dispose();
      manager.close();
      await server.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 60000);

  it('allocates fresh ownership after an idle instance is collected, without confusing it with reconnect', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ssh-mcp-remote-'));
    const stateDir = join(home, 'tasks');
    const counter = join(home, 'counter');
    const server = await startShellServer({ home });
    const manager = new SSHConnectionManager({ host: '127.0.0.1', port: server.port, username: 'test', password: 'test' });
    const session = new RemoteSession(manager, { stateDir });
    try {
      await session.execute(nativeCommand(counter), 30000);
      const previous = session.instanceId;
      await server.waitForIdle();
      await rm(join(stateDir, previous), { recursive: true, maxRetries: 5, retryDelay: 50 });
      expect(await session.execute(nativeCommand(counter), 30000)).toEqual({ stdout: 'beforeafter', stderr: '', code: 0 });
      expect(session.instanceId).not.toBe(previous);
      expect(await readFile(counter, 'utf8')).toBe('xx');
    } finally {
      await session.dispose();
      manager.close();
      await server.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 60000);

  it.skipIf(!liveLinux)('recovers the same Linux process after a real OpenSSH socket loss', async () => {
    const root = `/tmp/ssh-mcp-remote-${randomUUID()}`;
    const manager = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks` });
    const observer = new SSHConnectionManager(liveConfig);
    try {
      await manager.connect();
      await observer.connect();
      await observer.run({ command: `mkdir -p ${quoteShell(root)}` });
      const running = session.execute(`printf x >> ${quoteShell(`${root}/counter`)}; printf before; sleep 3; printf after`, 10000);
      const end = Date.now() + 10000;
      for (;;) {
        const result = await observer.run({ command: `test -f ${quoteShell(`${root}/counter`)}` });
        if (result.code === 0) break;
        if (Date.now() >= end) throw new Error('Business command was not dispatched');
        await delay(100);
      }
      manager.getConnection().destroy();
      expect(await running).toEqual({ stdout: 'beforeafter', stderr: '', code: 0 });
      const evidence = await observer.run({ command: `cat ${quoteShell(`${root}/counter`)}; find ${quoteShell(`${root}/tasks/${session.instanceId}`)} -mindepth 1 -type d` });
      expect(evidence.stdout.toString()).toBe('x');
    } finally {
      await session.dispose();
      manager.close();
      if (observer.isConnected()) await observer.run({ command: `rm -rf ${quoteShell(root)}` });
      observer.close();
    }
  }, 30000);

  it.skipIf(!liveLinux)('recovers an elevated interactive shell after real OpenSSH socket loss', async () => {
    const root = `/tmp/ssh-mcp-su-recovery-${randomUUID()}`;
    const manager = new SSHConnectionManager({ ...liveConfig, suPassword: 'secret' });
    const observer = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks` });
    try {
      await observer.connect();
      await observer.run({ command: `mkdir -p ${quoteShell(root)}` });
      const running = session.execute(`cd /tmp; export SSH_MCP_TEST_VALUE=retained; printf x >> ${quoteShell(`${root}/counter`)}; printf before; sleep 3; printf after`, 10000);
      const end = Date.now() + 15000;
      for (;;) {
        if ((await observer.run({ command: `test -f ${quoteShell(`${root}/counter`)}` })).code === 0) break;
        if (Date.now() >= end) throw new Error('Elevated business command was not dispatched');
        await delay(100);
      }
      manager.getConnection().destroy();
      expect(await running).toEqual({ stdout: 'beforeafter', stderr: '', code: 0 });
      expect(await session.execute('printf "%s:%s" "$PWD" "$SSH_MCP_TEST_VALUE"', 10000)).toEqual({ stdout: '/tmp:retained', stderr: '', code: 0 });
      expect((await observer.run({ command: `cat ${quoteShell(`${root}/counter`)}` })).stdout.toString()).toBe('x');
    } finally {
      await session.dispose();
      manager.close();
      if (observer.isConnected()) await observer.run({ command: `rm -rf ${quoteShell(root)}` });
      observer.close();
    }
  }, 30000);

  it.skipIf(!liveLinux)('cancels only the waiter and preserves a running task while another command succeeds', async () => {
    const root = `/tmp/ssh-mcp-cancel-${randomUUID()}`;
    const manager = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks`, cleanupAge: 1000, resultAge: 1000 });
    const controller = new AbortController();
    try {
      const running = session.execute(`printf x > ${quoteShell(`${root}/started`)}; sleep 2; printf done > ${quoteShell(`${root}/done`)}`, 0, { signal: controller.signal });
      const observed = running.catch(error => error);
      const end = Date.now() + 10000;
      for (;;) {
        if (manager.isConnected() && (await manager.run({ command: `test -f ${quoteShell(`${root}/started`)}` })).code === 0) break;
        if (Date.now() >= end) throw new Error('Business command was not dispatched');
        await delay(100);
      }
      controller.abort();
      expect((await observed).name).toBe('AbortError');
      expect(await session.execute('printf next', 10000)).toEqual({ stdout: 'next', stderr: '', code: 0 });
      await delay(2500);
      const result = await manager.run({ command: `cat ${quoteShell(`${root}/done`)}; cat ${quoteShell(`${root}/started`)}` });
      expect(result.stdout.toString()).toBe('donex');
      await waitForCleanup(manager, `${root}/tasks/${session.instanceId}`);
    } finally {
      await session.dispose();
      if (manager.isConnected()) await manager.run({ command: `rm -rf ${quoteShell(root)}` });
      manager.close();
    }
  }, 30000);

  it.skipIf(!liveLinux)('continues after the wait window without re-dispatching the command', async () => {
    const root = `/tmp/ssh-mcp-timeout-${randomUUID()}`;
    const manager = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks`, cleanupAge: 1000 });
    try {
      const outcome = await session.execute(`printf x > ${quoteShell(`${root}/started`)}; sleep 2; printf done > ${quoteShell(`${root}/done`)}`, 200);
      if (!('taskId' in outcome)) throw new Error('Expected a running task');
      expect(await session.wait(outcome.taskId, 10000)).toEqual({ stdout: '', stderr: '', code: 0 });
      const result = await manager.run({ command: `cat ${quoteShell(`${root}/done`)}; cat ${quoteShell(`${root}/started`)}` });
      expect(result.stdout.toString()).toBe('donex');
      await waitForCleanup(manager, `${root}/tasks/${session.instanceId}`);
    } finally {
      await session.dispose();
      if (manager.isConnected()) await manager.run({ command: `rm -rf ${quoteShell(root)}` });
      manager.close();
    }
  }, 30000);
});
