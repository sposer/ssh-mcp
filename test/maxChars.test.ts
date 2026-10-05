import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { startShellServer } from './ssh-fixture';
import { startMcpServer } from './mcp-fixture';

async function callExec(command: string, maxChars?: string) {
  const home = await mkdtemp(join(tmpdir(), 'ssh-mcp-max-chars-'));
  const server = await startShellServer({ home });
  let client: Awaited<ReturnType<typeof startMcpServer>> | undefined;
  try {
    const args = [`--host=127.0.0.1`, `--port=${server.port}`, '--user=test', '--password=test', `--stateDir=${join(home, 'tasks')}`];
    if (maxChars !== undefined) args.push(`--maxChars=${maxChars}`);
    client = await startMcpServer(args);
    return await client.callTool({ name: 'exec', arguments: { command } });
  } finally {
    await client?.close();
    await server.close();
    await rm(home, { recursive: true, force: true });
  }
}

describe('maxChars CLI configuration', () => {
  it('rejects commands over the default 1000-character limit', async () => {
    expect((await callExec('echo ' + 'x'.repeat(1000))).isError).toBe(true);
  }, 30000);

  it('respects a custom positive limit', async () => {
    expect((await callExec('echo ' + 'x'.repeat(50), '50')).isError).toBe(true);
  }, 30000);

  for (const maxChars of ['none', '0']) {
    it(`executes a command beyond the default limit with maxChars=${maxChars}`, async () => {
      const value = 'x'.repeat(1100);
      const result = await callExec('echo ' + value, maxChars);
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: value + (process.platform === 'win32' ? '\r\n' : '\n') }]);
    }, 30000);
  }

  it('falls back to the default limit for invalid values', async () => {
    expect((await callExec('echo ' + 'x'.repeat(1000), 'invalid')).isError).toBe(true);
  }, 30000);
});
