import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { parseConfig } from '../src/index';
import type { ExecutionResult, TransferRequest } from '../src/remote';
import { quoteShell } from '../src/protocol';
import { connectMcpServer, startMcpServer } from './mcp-fixture';
import { startShellServer } from './ssh-fixture';
import { nativeTests } from './setup';

function text(result: Awaited<ReturnType<Client['callTool']>>): string[] {
  return (result.content as { type: string; text: string }[]).map(content => content.text);
}

const target = { host: 'example.com', user: 'test' };
const singleTarget = () => parseConfig({ targets: { web: target } }, process.cwd());
const severalTargets = () => parseConfig({ targets: { web: target, db: { ...target, disableSudo: true } } }, process.cwd());

describe('MCP tool results', () => {
  let client: Client;
  let outcome: ExecutionResult;

  beforeEach(async () => {
    outcome = { stdout: '', stderr: '', code: 0 };
    client = await connectMcpServer(singleTarget(), async () => outcome);
  });
  afterEach(async () => { await client?.close(); });

  it('publishes command and transfer arguments and a separate task continuation tool', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(['download', 'exec', 'sudo-exec', 'upload', 'wait']);
    for (const name of ['exec', 'sudo-exec']) {
      const schema = tools.find(tool => tool.name === name)!.inputSchema;
      expect(Object.keys(schema.properties!).sort()).toEqual(['command', 'description', 'waitMs']);
      expect(schema.required).toEqual(['command']);
    }
    for (const name of ['upload', 'download']) {
      const schema = tools.find(tool => tool.name === name)!.inputSchema;
      expect(Object.keys(schema.properties!).sort()).toEqual(['localPath', 'remotePath', 'sudo', 'waitMs']);
      expect(schema.required!.sort()).toEqual(['localPath', 'remotePath']);
    }
    const schema = tools.find(tool => tool.name === 'wait')!.inputSchema;
    expect(Object.keys(schema.properties!).sort()).toEqual(['taskId', 'waitMs']);
    expect(schema.required).toEqual(['taskId']);
  });

  it('requires a target from the targets each tool can use when several are configured', async () => {
    const several = await connectMcpServer(severalTargets(), async () => outcome);
    try {
      const { tools } = await several.listTools();
      const schema = (name: string) => tools.find(tool => tool.name === name)!.inputSchema;
      for (const [name, targets] of [['exec', ['web', 'db']], ['sudo-exec', ['web']], ['upload', ['web', 'db']], ['download', ['web', 'db']]] as const) {
        expect(schema(name).properties!.target).toMatchObject({ enum: targets });
        expect(schema(name).required).toContain('target');
      }
      expect(schema('wait').properties).not.toHaveProperty('target');
    } finally {
      await several.close();
    }
  });

  it('passes the selected target to execution and refuses sudo where the target disables it', async () => {
    const commands: { target: string; sudo: boolean }[] = [];
    const transfers: { target: string; sudo?: boolean }[] = [];
    const several = await connectMcpServer(severalTargets(), async (_command, options) => {
      commands.push({ target: options.target, sudo: options.sudo === true });
      return outcome;
    }, undefined, async (selected, request) => {
      transfers.push({ target: selected, sudo: request.sudo });
      return { direction: request.direction, bytes: 0, path: request.remotePath };
    });
    try {
      expect((await several.callTool({ name: 'exec', arguments: { target: 'db', command: 'whoami' } })).isError).not.toBe(true);
      expect((await several.callTool({ name: 'sudo-exec', arguments: { target: 'web', command: 'whoami' } })).isError).not.toBe(true);
      expect((await several.callTool({ name: 'exec', arguments: { command: 'whoami' } })).isError).toBe(true);
      expect((await several.callTool({ name: 'sudo-exec', arguments: { target: 'db', command: 'whoami' } })).isError).toBe(true);
      expect(commands).toEqual([{ target: 'db', sudo: false }, { target: 'web', sudo: true }]);

      const paths = { localPath: 'local.bin', remotePath: '/srv/file' };
      expect((await several.callTool({ name: 'upload', arguments: { target: 'db', ...paths, sudo: true } })).isError).toBe(true);
      expect((await several.callTool({ name: 'download', arguments: { target: 'db', ...paths } })).isError).not.toBe(true);
      expect((await several.callTool({ name: 'upload', arguments: { target: 'web', ...paths, sudo: true } })).isError).not.toBe(true);
      expect(transfers).toEqual([{ target: 'db', sudo: false }, { target: 'web', sudo: true }]);
    } finally {
      await several.close();
    }
  });

  it('returns stdout verbatim without deduplicating lines or stripping terminal data', async () => {
    outcome.stdout = '  中\nsame\nsame\n\u001b[31mred\u001b[0m\n\n';
    const result = await client.callTool({ name: 'exec', arguments: { command: 'output' } });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toEqual([outcome.stdout]);
  });

  it('preserves both streams without treating a successful warning as a failed command', async () => {
    outcome = { stdout: 'completed\n', stderr: 'warning\n', code: 0 };
    const result = await client.callTool({ name: 'exec', arguments: { command: 'warning' } });
    expect(result.isError).not.toBe(true);
    const content = text(result);
    expect(content).toHaveLength(2);
    expect(content[0]).toBe(outcome.stdout);
    expect(content[1].endsWith(outcome.stderr)).toBe(true);
  });

  it('reports a nonzero exit with both streams and permits the next command', async () => {
    outcome = { stdout: 'partial result\n', stderr: 'failure detail\n', code: 7 };
    const result = await client.callTool({ name: 'exec', arguments: { command: 'failure' } });
    expect(result.isError).toBe(true);
    const content = text(result);
    expect(content).toHaveLength(3);
    expect(content[0]).toMatch(/\b7\b/);
    expect(content[1]).toBe(outcome.stdout);
    expect(content[2].endsWith(outcome.stderr)).toBe(true);
    outcome = { stdout: 'next', stderr: '', code: 0 };
    const next = await client.callTool({ name: 'exec', arguments: { command: 'next' } });
    expect(next.isError).not.toBe(true);
    expect(text(next)).toEqual(['next']);
  });

  it('returns a successful empty result when neither stream has output', async () => {
    const result = await client.callTool({ name: 'exec', arguments: { command: 'silent' } });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toEqual(['']);
  });
});

describe('MCP task continuation', () => {
  it('routes wait windows to the existing task and preserves output through a nonzero completion', async () => {
    const config = singleTarget();
    const taskId = 'synthetic-task';
    const runs: { command: string; waitMs: number }[] = [];
    const waits: { taskId: string; waitMs: number }[] = [];
    const client = await connectMcpServer(config, async (command, options) => {
      runs.push({ command, waitMs: options.waitMs });
      return { status: 'running', taskId, stdout: 'before\nsame\nsame\n中\n', stderr: 'warning\n' };
    }, async (id, waitMs) => {
      waits.push({ taskId: id, waitMs });
      return waits.length === 1
        ? { status: 'running', taskId: id, stdout: 'during\n', stderr: '' }
        : { stdout: 'after\n', stderr: 'failure\n', code: 7 };
    });
    try {
      const running = await client.callTool({ name: 'exec', arguments: { command: 'business-command', waitMs: 25 } });
      expect(running.isError).not.toBe(true);
      expect(running.structuredContent).toEqual({ status: 'running', taskId });
      expect(text(running).slice(1, 2)).toEqual(['before\nsame\nsame\n中\n']);
      expect(text(running)[2].endsWith('warning\n')).toBe(true);

      const pending = await client.callTool({ name: 'wait', arguments: { taskId } });
      expect(pending.isError).not.toBe(true);
      expect(pending.structuredContent).toEqual({ status: 'running', taskId });
      expect(text(pending).slice(1)).toEqual(['during\n']);

      const completed = await client.callTool({ name: 'wait', arguments: { taskId, waitMs: 0 } });
      expect(completed.isError).toBe(true);
      expect(completed.structuredContent).toBeUndefined();
      expect(text(completed)[0]).toMatch(/\b7\b/);
      expect(text(completed)[1]).toBe('after\n');
      expect(text(completed)[2].endsWith('failure\n')).toBe(true);
      expect(runs).toEqual([{ command: 'business-command', waitMs: 25 }]);
      expect(waits).toEqual([{ taskId, waitMs: config.timeout }, { taskId, waitMs: 0 }]);
    } finally {
      await client.close();
    }
  });

  it('routes a running transfer to wait and reports the completed copy without file content', async () => {
    const config = singleTarget();
    const taskId = 'synthetic-transfer';
    const transfers: { request: TransferRequest; waitMs: number }[] = [];
    const client = await connectMcpServer(config, async () => { throw new Error('Unexpected command'); }, async id => (
      { direction: 'upload', bytes: 4096, path: `/srv/${id}` }
    ), async (_target, request, waitMs) => {
      transfers.push({ request, waitMs });
      return { status: 'running', taskId, direction: request.direction, transferred: 1024, size: 4096 };
    });
    try {
      const running = await client.callTool({ name: 'upload', arguments: { localPath: 'local.bin', remotePath: '/srv/file', sudo: true } });
      expect(running.isError).not.toBe(true);
      expect(running.structuredContent).toEqual({ status: 'running', taskId, transferred: 1024, size: 4096 });
      expect(transfers).toEqual([{ request: { direction: 'upload', localPath: 'local.bin', remotePath: '/srv/file', sudo: true }, waitMs: config.timeout }]);

      const completed = await client.callTool({ name: 'wait', arguments: { taskId, waitMs: 0 } });
      expect(completed.isError).not.toBe(true);
      expect(completed.structuredContent).toBeUndefined();
      expect(text(completed)).toHaveLength(1);
      expect(text(completed)[0]).toMatch(/\b4096\b.*\/srv\/synthetic-transfer$/);
    } finally {
      await client.close();
    }
  });
});

function powershell(script: string): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

function outputCommand(stdout: string, stderr = '', code = 0): string {
  if (process.platform !== 'win32') return `printf '%s' ${quoteShell(stdout)}; printf '%s' ${quoteShell(stderr)} >&2; exit ${code}`;
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
  return powershell(`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Out.Write(${literal(stdout)}); [Console]::Error.Write(${literal(stderr)}); exit ${code}`);
}

describe.skipIf(!nativeTests)('native SSH to MCP result integration', () => {
  let home: string;
  let server: Awaited<ReturnType<typeof startShellServer>>;
  let client: Client;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ssh-mcp-results-'));
    server = await startShellServer({ home });
    client = await startMcpServer({
      timeout: 60000, maxChars: 0,
      targets: { local: { host: '127.0.0.1', port: server.port, user: 'test', stateDir: join(home, 'tasks') } },
    });
  });
  afterEach(async () => {
    try {
      await client?.close();
    } finally {
      await server?.close();
      if (home) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('carries a real failed command through stdio with both streams and a usable next command', async () => {
    const result = await client.callTool({ name: 'exec', arguments: { command: outputCommand('  中\nsame\nsame\n', 'failure\n', 7) } });
    expect(result.isError).toBe(true);
    expect(text(result)[1]).toBe('  中\nsame\nsame\n');
    expect(text(result)[2].endsWith('failure\n')).toBe(true);
    const next = await client.callTool({ name: 'exec', arguments: { command: outputCommand('next') } });
    expect(next.isError).not.toBe(true);
    expect(text(next)).toEqual(['next']);
  }, 30000);

  it('runs each command on its target and continues a task through the target that owns it', async () => {
    const otherHome = await mkdtemp(join(tmpdir(), 'ssh-mcp-results-'));
    const other = await startShellServer({ home: otherHome });
    let routed: Client | undefined;
    try {
      routed = await startMcpServer({
        timeout: 60000, maxChars: 0,
        targets: {
          first: { host: '127.0.0.1', port: server.port, user: 'test', stateDir: join(home, 'routed') },
          second: { host: '127.0.0.1', port: other.port, user: 'test', stateDir: join(otherHome, 'routed') },
        },
      });
      const first = await routed.callTool({ name: 'exec', arguments: { target: 'first', command: outputCommand('first') } });
      expect(text(first)).toEqual(['first']);

      const delayed = process.platform === 'win32'
        ? powershell(`$ProgressPreference='SilentlyContinue'; Start-Sleep -Milliseconds 1000; [Console]::Out.Write('second')`)
        : `sleep 1; ${outputCommand('second')}`;
      const running = await routed.callTool({ name: 'exec', arguments: { target: 'second', command: delayed, waitMs: 1 } });
      expect(running.structuredContent).toEqual({ status: 'running', taskId: expect.any(String) });
      const { taskId } = running.structuredContent as { taskId: string };
      const completed = await routed.callTool({ name: 'wait', arguments: { taskId, waitMs: 0 } });
      expect(completed.isError).not.toBe(true);
      expect([...text(running).slice(1), ...text(completed)].join('')).toBe('second');
      for (const directory of [join(home, 'routed'), join(otherHome, 'routed')]) {
        expect((await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory())).toHaveLength(1);
      }
    } finally {
      try {
        await routed?.close();
      } finally {
        await other.close();
        await rm(otherHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }, 120000);

  it('continues a gated command through real stdio without losing output or repeating its side effect', async () => {
    const counter = join(home, 'counter');
    const gate = join(home, 'gate');
    const tasks = join(home, 'tasks');
    const before = 'before\nsame\nsame\n中\n';
    const beforeError = 'warning before\n';
    const after = 'after\nsame\nsame\n';
    const afterError = 'failure after\n';
    const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const command = process.platform === 'win32'
      ? powershell(`$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [IO.File]::AppendAllText(${literal(counter)}, 'x'); [Console]::Out.Write(${literal(before)}); [Console]::Error.Write(${literal(beforeError)}); while (-not [IO.File]::Exists(${literal(gate)})) { Start-Sleep -Milliseconds 100 }; [Console]::Out.Write(${literal(after)}); [Console]::Error.Write(${literal(afterError)}); exit 7`)
      : `printf x >> ${quoteShell(counter)}; (${outputCommand(before, beforeError)}); while [ ! -f ${quoteShell(gate)} ]; do sleep 0.1; done; ${outputCommand(after, afterError, 7)}`;
    let stdout = '';
    let stderr = '';
    let taskId = '';
    const collect = (result: Awaited<ReturnType<Client['callTool']>>) => {
      for (const chunk of text(result).slice(1)) {
        if (chunk.startsWith('stderr:\n')) stderr += chunk.slice('stderr:\n'.length);
        else stdout += chunk;
      }
    };
    try {
      let running = await client.callTool({ name: 'exec', arguments: { command, waitMs: 10000 } });
      const startDeadline = Date.now() + 45000;
      for (;;) {
        expect(running.isError).not.toBe(true);
        expect(running.structuredContent).toEqual({ status: 'running', taskId: expect.any(String) });
        const id = (running.structuredContent as { taskId: string }).taskId;
        if (taskId) expect(id).toBe(taskId);
        else taskId = id;
        collect(running);
        if (stdout === before && stderr === beforeError) break;
        expect(stdout).toBe(before.slice(0, stdout.length));
        expect(stderr).toBe(beforeError.slice(0, stderr.length));
        if (Date.now() >= startDeadline) {
          const [owner] = (await readdir(tasks, { withFileTypes: true })).filter(entry => entry.isDirectory());
          const files = await Promise.all(['stdout', 'stderr'].map(name => readFile(join(tasks, owner.name, taskId, name), 'utf8')));
          throw new Error(`Gated command did not publish its initial output: ${JSON.stringify({ stdout, stderr, files, counter: await readFile(counter, 'utf8') })}`);
        }
        running = await client.callTool({ name: 'wait', arguments: { taskId, waitMs: 5000 } });
      }

      await writeFile(gate, '');
      const completionDeadline = Date.now() + 45000;
      let completed;
      for (;;) {
        completed = await client.callTool({ name: 'wait', arguments: { taskId, waitMs: 5000 } });
        collect(completed);
        if (completed.structuredContent?.status !== 'running') break;
        expect(completed.isError).not.toBe(true);
        expect(completed.structuredContent).toEqual({ status: 'running', taskId });
        if (Date.now() >= completionDeadline) throw new Error('Gated command did not complete after releasing its gate');
      }
      expect(completed.isError).toBe(true);
      expect(completed.structuredContent).toBeUndefined();
      expect(text(completed)[0]).toMatch(/\b7\b/);
      expect(stdout).toBe(before + after);
      expect(stderr).toBe(beforeError + afterError);
      expect(await readFile(counter, 'utf8')).toBe('x');
      await server.waitForIdle();
      const owners = (await readdir(tasks, { withFileTypes: true })).filter(entry => entry.isDirectory());
      expect(owners).toHaveLength(1);
      const entries = await readdir(join(tasks, owners[0].name), { withFileTypes: true });
      expect(entries.filter(entry => entry.isDirectory())).toHaveLength(0);
    } finally {
      await writeFile(gate, '');
    }
  }, 120000);

  it('reports uncertain completion without replaying the command', async () => {
    const counter = join(home, 'counter');
    const tasks = join(home, 'tasks');
    const gate = join(home, 'gate');
    const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const command = process.platform === 'win32'
      ? powershell(`$ProgressPreference='SilentlyContinue'; [IO.File]::AppendAllText(${literal(counter)}, 'x'); foreach ($owner in [IO.Directory]::GetDirectories(${literal(tasks)})) { $path=Join-Path $owner 'instance.json'; $state=[IO.File]::ReadAllText($path)|ConvertFrom-Json; $state.generation='unavailable'; [IO.File]::WriteAllText($path+'.new', (ConvertTo-Json -InputObject $state -Compress), [Text.UTF8Encoding]::new($false)); [IO.File]::Replace($path+'.new', $path, [NullString]::Value) }; while (-not [IO.File]::Exists(${literal(gate)})) { Start-Sleep -Milliseconds 100 }`)
      : `printf x >> ${quoteShell(counter)}; printf unavailable > ${quoteShell(tasks)}/*/generation; while [ ! -f ${quoteShell(gate)} ]; do sleep 0.1; done`;
    try {
      const result = await client.callTool({ name: 'exec', arguments: { command } });
      expect(result.isError).toBe(true);
      expect(await readFile(counter, 'utf8')).toBe('x');
    } finally {
      await writeFile(gate, '');
      const [owner] = await readdir(tasks);
      const [task] = (await readdir(join(tasks, owner), { withFileTypes: true })).filter(entry => entry.isDirectory());
      const resultPath = join(tasks, owner, task.name, process.platform === 'win32' ? 'result.json' : 'result');
      const end = Date.now() + 10000;
      while (!(await readFile(resultPath).catch(() => null))) {
        if (Date.now() >= end) throw new Error('Uncertain task did not finish after releasing the test gate');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }, 30000);
});
