import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'child_process';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { utils } from 'ssh2';
import { SSHConnectionManager } from '../src/connection';
import { quoteShell } from '../src/protocol';
import { RemoteSession, type TaskOutcome } from '../src/remote';
import { elevatedDownload, elevatedUpload } from '../src/transfer';
import { prepareLinuxSshFixture, startSftpServer, type SftpOperation } from './ssh-fixture';
import { nativeTests } from './setup';

const { OPEN_MODE } = utils.sftp;
const MiB = 1024 * 1024;

function runningTask(outcome: TaskOutcome): string {
  if (!('taskId' in outcome)) throw new Error('Expected a running transfer');
  return outcome.taskId;
}

describe('SFTP file transfer', () => {
  let root: string;
  let home: string;
  let operations: SftpOperation[];
  let intercept: (operation: SftpOperation) => void | 'disconnect' | Promise<void>;
  let server: Awaited<ReturnType<typeof startSftpServer>>;
  let manager: SSHConnectionManager;
  let session: RemoteSession;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfer-'));
    home = join(root, 'home', 'test');
    await mkdir(home, { recursive: true });
    operations = [];
    intercept = () => {};
    server = await startSftpServer({ root, intercept: operation => { operations.push(operation); return intercept(operation); } });
    manager = new SSHConnectionManager({ host: '127.0.0.1', port: server.port, username: 'test', password: 'test' });
    session = new RemoteSession(manager);
  });
  afterEach(async () => {
    await session.dispose();
    manager.close();
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('replaces larger files in both directions with content beyond the parallel window', async () => {
    const content = randomBytes(3 * MiB + 123);
    const source = join(root, 'source.bin');
    const target = join(root, 'target.bin');
    await writeFile(source, content);
    await mkdir(join(home, 'nested'));
    await writeFile(join(home, 'nested', 'data.bin'), randomBytes(4 * MiB));
    await writeFile(target, randomBytes(5 * MiB));

    expect(await session.transfer({ direction: 'upload', localPath: source, remotePath: '~/nested/data.bin' }, 0))
      .toEqual({ direction: 'upload', bytes: content.length, path: '~/nested/data.bin' });
    expect((await readFile(join(home, 'nested', 'data.bin'))).equals(content)).toBe(true);
    expect(await session.transfer({ direction: 'download', localPath: target, remotePath: 'nested/data.bin' }, 0))
      .toEqual({ direction: 'download', bytes: content.length, path: target });
    expect((await readFile(target)).equals(content)).toBe(true);
  });

  it('resumes interrupted copies from the confirmed offset instead of restarting', async () => {
    const content = randomBytes(4 * MiB);
    const source = join(root, 'source.bin');
    const target = join(root, 'target.bin');
    await writeFile(source, content);
    const interrupted = new Set<SftpOperation['op']>();
    intercept = ({ op, offset }) => {
      if ((op === 'write' || op === 'read') && offset! >= 3 * MiB && !interrupted.has(op)) {
        interrupted.add(op);
        return 'disconnect';
      }
    };

    expect(await session.transfer({ direction: 'upload', localPath: source, remotePath: 'data.bin' }, 0))
      .toMatchObject({ bytes: content.length });
    expect((await readFile(join(home, 'data.bin'))).equals(content)).toBe(true);
    const reopened = operations.find(operation => operation.connection === 2 && operation.op === 'open')!;
    expect(reopened.flags! & OPEN_MODE.TRUNC).toBe(0);
    const resumedWrites = operations.filter(operation => operation.connection === 2 && operation.op === 'write');
    expect(Math.min(...resumedWrites.map(operation => operation.offset!))).toBeGreaterThan(0);

    expect(await session.transfer({ direction: 'download', localPath: target, remotePath: 'data.bin' }, 0))
      .toMatchObject({ bytes: content.length });
    expect((await readFile(target)).equals(content)).toBe(true);
    const resumedReads = operations.filter(operation => operation.connection === 3 && operation.op === 'read');
    expect(Math.min(...resumedReads.map(operation => operation.offset!))).toBeGreaterThan(0);
    expect(server.connections).toBe(3);
  });

  it('returns a resumable handle and keeps copying after its waiter is canceled', async () => {
    const content = randomBytes(256 * 1024);
    const source = join(root, 'source.bin');
    await writeFile(source, content);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    intercept = ({ op }) => op === 'write' ? gate : undefined;

    const running = await session.transfer({ direction: 'upload', localPath: source, remotePath: 'first.bin' }, 20);
    expect(running).toEqual({ status: 'running', taskId: expect.any(String), direction: 'upload', transferred: 0, size: content.length });
    const controller = new AbortController();
    const canceled = session.transfer({ direction: 'upload', localPath: source, remotePath: 'second.bin' }, 0, controller.signal).catch(error => error);
    controller.abort();
    expect((await canceled).name).toBe('AbortError');
    release();

    const taskId = runningTask(running);
    expect(await session.wait(taskId, 0)).toEqual({ direction: 'upload', bytes: content.length, path: 'first.bin' });
    await expect(session.wait(taskId, 10)).rejects.toThrow();
    const end = Date.now() + 5000;
    while (!await readFile(join(home, 'second.bin')).then(data => data.equals(content), () => false)) {
      if (Date.now() >= end) throw new Error('Canceling the waiter stopped its transfer');
      await delay(20);
    }
  });

  it('keeps the local file when the remote source cannot be opened', async () => {
    const target = join(root, 'keep.txt');
    await writeFile(target, 'keep');
    await expect(session.transfer({ direction: 'download', localPath: target, remotePath: 'missing.bin' }, 0)).rejects.toThrow('missing.bin');
    expect(await readFile(target, 'utf8')).toBe('keep');
  });

  it('removes staged content and keeps diagnostics when the elevated copy fails', async () => {
    const source = join(root, 'source.bin');
    await writeFile(source, 'content');
    const elevation = { staging: '/home/test/staging', run: async () => ({ stdout: '', stderr: 'denied', code: 1 }) };
    const signal = new AbortController().signal;
    await expect(elevatedUpload(manager, source, '/etc/target', elevation, { transferred: 0 }, signal)).rejects.toThrow('denied');
    await expect(elevatedDownload(manager, '/etc/source', join(root, 'target.bin'), elevation, { transferred: 0 }, signal)).rejects.toThrow('denied');
    expect(operations.filter(operation => operation.op === 'open' && operation.path === elevation.staging)).toHaveLength(2);
    await expect(access(join(home, 'staging'))).rejects.toThrow();
  });
});

const container = process.env.SSH_MCP_TEST_CONTAINER;
const liveConfig = {
  host: process.env.SSH_HOST || '127.0.0.1',
  port: Number(process.env.SSH_PORT || 2222),
  username: process.env.SSH_USER || 'test',
  password: process.env.SSH_PASSWORD || 'secret',
};

function containerShell(script: string): Buffer {
  // The selected disposable container is inspected as root, independently of the SSH account under test.
  return execFileSync('docker', ['exec', container!, 'sh', '-c', script], { windowsHide: true, maxBuffer: 64 * MiB });
}

describe.skipIf(!nativeTests || !container)('live OpenSSH file transfer', () => {
  beforeAll(() => prepareLinuxSshFixture(container!, liveConfig.username));

  it('copies through the account home and resumes after real socket loss', async () => {
    const id = randomUUID();
    const local = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfer-'));
    const content = randomBytes(64 * MiB);
    const manager = new SSHConnectionManager(liveConfig);
    const session = new RemoteSession(manager);
    try {
      await writeFile(join(local, 'source.bin'), content);
      let outcome = await session.transfer({ direction: 'upload', localPath: join(local, 'source.bin'), remotePath: `~/transfer-${id}.bin` }, 1);
      const taskId = runningTask(outcome);
      while ('status' in outcome && outcome.status === 'running' && 'transferred' in outcome && outcome.transferred === 0) outcome = await session.wait(taskId, 5);
      if (!('transferred' in outcome)) throw new Error('Upload completed before the connection could be interrupted');
      expect(outcome.transferred).toBeLessThan(content.length);
      manager.getConnection().destroy();
      expect(await session.wait(taskId, 0)).toEqual({ direction: 'upload', bytes: content.length, path: `~/transfer-${id}.bin` });
      const home = containerShell(`getent passwd ${quoteShell(liveConfig.username)} | cut -d: -f6`).toString().trim();
      const digest = containerShell(`sha256sum ${quoteShell(`${home}/transfer-${id}.bin`)}`).toString().split(' ')[0];
      expect(digest).toBe(createHash('sha256').update(content).digest('hex'));

      expect(await session.transfer({ direction: 'download', localPath: join(local, 'target.bin'), remotePath: `transfer-${id}.bin` }, 0))
        .toEqual({ direction: 'download', bytes: content.length, path: join(local, 'target.bin') });
      expect((await readFile(join(local, 'target.bin'))).equals(content)).toBe(true);
    } finally {
      await session.dispose();
      manager.close();
      containerShell(`rm -f "$(getent passwd ${quoteShell(liveConfig.username)} | cut -d: -f6)"/transfer-${id}.bin`);
      await rm(local, { recursive: true, force: true });
    }
  }, 60000);

  for (const [mode, credentials] of [['sudo', { sudoPassword: 'secret' }], ['su', { suPassword: 'secret' }]] as const) {
    it(`copies root-only files through ${mode} while keeping the existing owner and mode`, async () => {
      const id = randomUUID();
      const remote = `/root/ssh-mcp-transfer-${id}`;
      const stateDir = `/tmp/ssh-mcp-transfer-${id}`;
      const local = await mkdtemp(join(tmpdir(), 'ssh-mcp-transfer-'));
      const content = randomBytes(300 * 1024 + 7);
      const manager = new SSHConnectionManager({ ...liveConfig, ...credentials });
      const session = new RemoteSession(manager, { stateDir });
      try {
        containerShell(`mkdir -m 700 ${quoteShell(remote)} && printf 'old content that is longer' > ${quoteShell(`${remote}/existing`)} && chmod 640 ${quoteShell(`${remote}/existing`)} && printf secret > ${quoteShell(`${remote}/source`)} && chmod 600 ${quoteShell(`${remote}/source`)}`);
        await writeFile(join(local, 'source.bin'), content);

        expect(await session.transfer({ direction: 'upload', localPath: join(local, 'source.bin'), remotePath: `${remote}/existing`, sudo: true }, 0))
          .toEqual({ direction: 'upload', bytes: content.length, path: `${remote}/existing` });
        expect(containerShell(`cat ${quoteShell(`${remote}/existing`)}`).equals(content)).toBe(true);
        expect(containerShell(`stat -c %a:%U:%G ${quoteShell(`${remote}/existing`)}`).toString().trim()).toBe('640:root:root');

        expect(await session.transfer({ direction: 'download', localPath: join(local, 'target.bin'), remotePath: `${remote}/source`, sudo: true }, 0))
          .toEqual({ direction: 'download', bytes: 6, path: join(local, 'target.bin') });
        expect(await readFile(join(local, 'target.bin'), 'utf8')).toBe('secret');

        const relative = await session.transfer({ direction: 'upload', localPath: join(local, 'source.bin'), remotePath: `relative-${id}`, sudo: true }, 0);
        const home = containerShell(`getent passwd ${quoteShell(liveConfig.username)} | cut -d: -f6`).toString().trim();
        expect(relative).toEqual({ direction: 'upload', bytes: content.length, path: `${home}/relative-${id}` });
        expect(containerShell(`cat ${quoteShell(`${home}/relative-${id}`)}`).equals(content)).toBe(true);
        expect(containerShell(`find ${quoteShell(stateDir)} -name 'transfer-*'`).toString()).toBe('');
      } finally {
        await session.dispose();
        manager.close();
        containerShell(`rm -rf ${quoteShell(remote)} ${quoteShell(stateDir)} "$(getent passwd ${quoteShell(liveConfig.username)} | cut -d: -f6)"/relative-${id}`);
        await rm(local, { recursive: true, force: true });
      }
    }, 60000);
  }
});
