import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { resolveRuntimeConfig } from '../src/index';
import type { ExecutionResult } from '../src/remote';
import { quoteShell } from '../src/protocol';
import { connectMcpServer, startMcpServer } from './mcp-fixture';
import { startShellServer } from './ssh-fixture';
import { nativeTests } from './setup';

function text(result: Awaited<ReturnType<Client['callTool']>>): string[] {
  return (result.content as { type: string; text: string }[]).map(content => content.text);
}

describe('MCP tool results', () => {
  let client: Client;
  let outcome: ExecutionResult;

  beforeEach(async () => {
    outcome = { stdout: '', stderr: '', code: 0 };
    client = await connectMcpServer(resolveRuntimeConfig({}, {}), async () => outcome);
  });
  afterEach(async () => { await client?.close(); });

  it('keeps execution identity out of the tool arguments', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(['exec', 'sudo-exec']);
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties!).sort()).toEqual(['command', 'description']);
      expect(tool.inputSchema.required).toEqual(['command']);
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
    client = await startMcpServer([
      '--host=127.0.0.1', `--port=${server.port}`, '--user=test', '--password=test',
      '--timeout=60000', '--maxChars=none', `--stateDir=${join(home, 'tasks')}`,
    ]);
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

  it('reports uncertain completion without exposing identity or replaying the command', async () => {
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
      expect(text(result).join('\n')).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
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
