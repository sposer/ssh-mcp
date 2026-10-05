import { describe, it, expect, beforeAll } from 'bun:test';
import { randomUUID } from 'crypto';
import { startMcpServer } from './mcp-fixture';
import { prepareLinuxSshFixture } from './ssh-fixture';

async function runMcpCommand(command: string, description?: string, extraArgs: string[] = [], toolName = 'exec') {
  const client = await startMcpServer([
    `--host=${process.env.SSH_HOST}`, `--port=${process.env.SSH_PORT || '2222'}`,
    `--user=${process.env.SSH_USER || 'test'}`, `--password=${process.env.SSH_PASSWORD || 'secret'}`,
    `--stateDir=/tmp/ssh-mcp-description-${randomUUID()}`, '--cleanupAge=1000', ...extraArgs,
  ]);
  try {
    return await client.callTool({ name: toolName, arguments: { command, ...(description === undefined ? {} : { description }) } });
  } finally {
    await client.close();
  }
}

describe.skipIf(!process.env.SSH_MCP_TEST_CONTAINER || !process.env.SSH_HOST)('command description functionality', () => {
  beforeAll(() => prepareLinuxSshFixture(process.env.SSH_MCP_TEST_CONTAINER!, process.env.SSH_USER || 'test'));

  for (const description of [undefined, 'This is a test command', 'List all files # detailed format', '']) {
    it(`executes the command with description=${JSON.stringify(description)}`, async () => {
      const result = await runMcpCommand('printf description-output', description);
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: 'description-output' }]);
    }, 30000);
  }

  it('executes sudo-exec with a description', async () => {
    const result = await runMcpCommand('whoami', 'Check current user identity', ['--sudoPassword=secret'], 'sudo-exec');
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'root\n' }]);
  }, 30000);
});
