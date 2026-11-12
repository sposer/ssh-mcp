import { beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { SSHConnectionManager } from '../src/connection';
import { RemoteSession } from '../src/remote';
import { quoteShell } from '../src/protocol';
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
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks`, cleanupAge: 1000 });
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

  it.skipIf(!liveLinux)('reports the execution deadline without re-dispatching the timed-out command', async () => {
    const root = `/tmp/ssh-mcp-timeout-${randomUUID()}`;
    const manager = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager, { stateDir: `${root}/tasks`, cleanupAge: 1000 });
    try {
      const outcome = await session.execute(`printf x > ${quoteShell(`${root}/started`)}; sleep 2; printf done > ${quoteShell(`${root}/done`)}`, 200).catch(error => error);
      expect(outcome).toBeInstanceOf(Error);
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
});
