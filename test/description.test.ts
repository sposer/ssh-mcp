import { describe, it, expect, beforeAll } from 'bun:test';
import { randomUUID } from 'crypto';
import { parseConfig } from '../src/index';
import { connectMcpServer, startMcpServer } from './mcp-fixture';
import { prepareLinuxSshFixture } from './ssh-fixture';
import { nativeTests } from './setup';

describe('MCP command descriptions', () => {
  it('passes optional annotations and the selected execution mode through the shared tool registration', async () => {
    const calls: { command: string; sudo: boolean }[] = [];
    const config = parseConfig({ targets: { web: { host: 'example.com', user: 'test' } } }, process.cwd());
    const client = await connectMcpServer(config, async (command, options) => {
      calls.push({ command, sudo: options.sudo === true });
      return { stdout: 'completed', stderr: '', code: 0 };
    });
    try {
      for (const name of ['exec', 'sudo-exec']) {
        for (const [description, suffix] of [
          [undefined, ''], ['', ''], ['Explain command', ' # Explain command'],
          ['List files # detail', ' # List files \\# detail'],
        ] as const) {
          await client.callTool({ name, arguments: { command: '  printf completed  ', ...(description === undefined ? {} : { description }) } });
          expect(calls.at(-1)).toEqual({ command: `printf completed${suffix}`, sudo: name === 'sudo-exec' });
        }
      }
    } finally {
      await client.close();
    }
  });
});

describe.skipIf(!nativeTests || !process.env.SSH_MCP_TEST_CONTAINER || !process.env.SSH_HOST)('native shell command descriptions', () => {
  beforeAll(() => prepareLinuxSshFixture(process.env.SSH_MCP_TEST_CONTAINER!, process.env.SSH_USER || 'test'));

  it('leaves ordinary and sudo command behavior unchanged when the description contains a comment marker', async () => {
    const client = await startMcpServer({
      cleanupAge: 1000,
      targets: {
        container: {
          host: process.env.SSH_HOST, port: Number(process.env.SSH_PORT || '2222'), user: process.env.SSH_USER || 'test',
          passwordEnv: 'SSH_PASSWORD', sudoPasswordEnv: 'SSH_MCP_TEST_SUDO_PASSWORD',
          stateDir: `/tmp/ssh-mcp-description-${randomUUID()}`,
        },
      },
    }, { ...process.env, SSH_PASSWORD: process.env.SSH_PASSWORD || 'secret', SSH_MCP_TEST_SUDO_PASSWORD: 'secret' });
    try {
      for (const [name, command, output] of [
        ['exec', 'printf description-output', 'description-output'], ['sudo-exec', 'whoami', 'root\n'],
      ]) {
        const result = await client.callTool({ name, arguments: { command, description: 'Check output # detail' } });
        expect(result.isError).not.toBe(true);
        expect(result.content).toEqual([{ type: 'text', text: output }]);
      }
    } finally {
      await client.close();
    }
  }, 30000);
});
