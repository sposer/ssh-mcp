import { describe, it, expect, beforeAll } from 'bun:test';
import { randomUUID } from 'crypto';
import { startMcpServer } from './mcp-fixture';
import { prepareLinuxSshFixture } from './ssh-fixture';
import { nativeTests } from './setup';

const container = process.env.SSH_MCP_TEST_CONTAINER;

async function runMcpCommands(commands: string[], passwords: { su?: string; sudo?: string } = {}, toolName = 'sudo-exec') {
  const client = await startMcpServer({
    timeout: 30000,
    targets: {
      container: {
        host: process.env.SSH_HOST || '127.0.0.1',
        port: Number(process.env.SSH_PORT || 2222),
        user: process.env.SSH_USER || 'test',
        passwordEnv: 'SSH_PASSWORD',
        stateDir: `/tmp/ssh-mcp-sudo-${randomUUID()}`,
        ...(passwords.su === undefined ? {} : { suPasswordEnv: 'SSH_MCP_TEST_SU_PASSWORD' }),
        ...(passwords.sudo === undefined ? {} : { sudoPasswordEnv: 'SSH_MCP_TEST_SUDO_PASSWORD' }),
      },
    },
  }, {
    ...process.env,
    SSH_PASSWORD: process.env.SSH_PASSWORD || 'secret',
    ...(passwords.su === undefined ? {} : { SSH_MCP_TEST_SU_PASSWORD: passwords.su }),
    ...(passwords.sudo === undefined ? {} : { SSH_MCP_TEST_SUDO_PASSWORD: passwords.sudo }),
  });
  try {
    const results = [];
    for (const command of commands) results.push(await client.callTool({ name: toolName, arguments: { command } }));
    return results;
  } finally {
    await client.close();
  }
}

describe.skipIf(!nativeTests || !container)('sudo-exec tool authentication', () => {
  beforeAll(() => prepareLinuxSshFixture(container!, process.env.SSH_USER || 'test'));

  it('keeps an authenticated su PTY and shell state across MCP tool calls', async () => {
    const results = await runMcpCommands([
      'cd /tmp; export SSH_MCP_TEST_VALUE=retained; test -t 0 && test -t 1 && whoami',
      'printf "%s:%s" "$PWD" "$SSH_MCP_TEST_VALUE"',
    ], { su: 'secret' }, 'exec');
    expect(results.every(result => result.isError !== true)).toBe(true);
    expect((results[0].content as { text: string }[])[0].text.trim()).toBe('root');
    expect(results[1].content).toEqual([{ type: 'text', text: '/tmp:retained' }]);
  }, 60000);

  it('falls back to ordinary execution after su authentication fails without returning authentication output', async () => {
    const [result] = await runMcpCommands(['whoami'], { su: 'wrongpass' }, 'exec');
    expect(result.isError).not.toBe(true);
    expect((result.content as { text: string }[])[0].text.trim()).toBe(process.env.SSH_USER || 'test');
  }, 60000);

  it('fails when sudo needs a password and none is supplied', async () => {
    const [result] = await runMcpCommands(['whoami']);
    expect(result.isError).toBe(true);
  }, 60000);

  it('rejects a wrong sudo password', async () => {
    const [result] = await runMcpCommands(['whoami'], { sudo: 'wrongpass' });
    expect(result.isError).toBe(true);
  }, 60000);

  it('executes with the supplied sudo password', async () => {
    const [result] = await runMcpCommands(['whoami'], { sudo: 'secret' });
    expect(result.isError).not.toBe(true);
    expect((result.content as { text: string }[])[0].text.trim()).toBe('root');
  }, 60000);
});
