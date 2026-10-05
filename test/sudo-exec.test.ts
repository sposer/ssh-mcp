import { describe, it, expect, beforeAll } from 'bun:test';
import { spawn } from 'child_process';
import { join } from 'path';
import { prepareLinuxSshFixture } from './ssh-fixture';

const testServerPath = join(process.cwd(), 'src', 'index.ts');
const container = process.env.SSH_MCP_TEST_CONTAINER;

async function runMcpCommands(commands: string[], extraArgs: string[] = [], toolName = 'sudo-exec'): Promise<any[]> {
  const child = spawn(process.execPath, [
    testServerPath,
    `--host=${process.env.SSH_HOST || '127.0.0.1'}`,
    `--port=${process.env.SSH_PORT || 2222}`,
    `--user=${process.env.SSH_USER || 'test'}`,
    `--password=${process.env.SSH_PASSWORD || 'secret'}`,
    '--timeout=30000', ...extraArgs,
  ], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SSH_MCP_TEST: '1' } });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  try {
    const responses = await new Promise<any[]>((resolve, reject) => {
      const received: any[] = [];
      let buffer = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`MCP response timeout: ${stderr}`)), 45000);
      const call = () => child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: received.length + 1, method: 'tools/call',
        params: { name: toolName, arguments: { command: commands[received.length] } },
      }) + '\n');
      child.stderr.on('data', data => { stderr += data.toString(); });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('exit', code => {
        clearTimeout(timer);
        if (received.length !== commands.length) reject(new Error(`MCP exited ${code}: ${stderr}`));
      });
      child.stdout.on('data', data => {
        buffer += data.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          let message;
          try { message = JSON.parse(line); } catch { continue; }
          if (message.id === 0) call();
          else if (message.id > 0) {
            received.push(message);
            if (received.length === commands.length) { clearTimeout(timer); resolve(received); }
            else call();
          }
        }
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 0, method: 'initialize',
        params: { capabilities: {}, clientInfo: { name: 'sudo-test', version: '1' }, protocolVersion: '0.1.0' },
      }) + '\n');
    });
    child.stdin.end();
    await exited;
    return responses;
  } finally {
    if (child.exitCode === null) { child.kill(); await exited; }
  }
}

describe.skipIf(!container)('sudo-exec tool authentication', () => {
  beforeAll(() => prepareLinuxSshFixture(container!, process.env.SSH_USER || 'test'));

  it('keeps an authenticated su PTY and shell state across MCP tool calls', async () => {
    const results = await runMcpCommands([
      'cd /tmp; export SSH_MCP_TEST_VALUE=retained; test -t 0 && test -t 1 && whoami',
      'printf "%s:%s" "$PWD" "$SSH_MCP_TEST_VALUE"',
    ], ['--suPassword=secret'], 'exec');
    expect(results.every(result => result.error === undefined && result.result?.isError !== true)).toBe(true);
    expect(results[0].result.content[0].text.trim()).toBe('root');
    expect(results[1].result.content[0].text).toBe('/tmp:retained');
  }, 60000);

  it('falls back to ordinary execution after su authentication fails without returning authentication output', async () => {
    const [result] = await runMcpCommands(['whoami'], ['--suPassword=wrongpass'], 'exec');
    expect(result.result?.isError).not.toBe(true);
    expect(result.result.content[0].text.trim()).toBe(process.env.SSH_USER || 'test');
  }, 60000);

  it('fails when sudo needs a password and none is supplied', async () => {
    const [result] = await runMcpCommands(['whoami']);
    expect(result.result?.isError).toBe(true);
  }, 60000);

  it('reports an empty command as invalid', async () => {
    const [result] = await runMcpCommands([''], ['--sudoPassword=secret']);
    expect(result.result?.isError).toBe(true);
  }, 60000);

  it('rejects a wrong sudo password', async () => {
    const [result] = await runMcpCommands(['whoami'], ['--sudoPassword=wrongpass']);
    expect(result.result?.isError).toBe(true);
  }, 60000);

  it('executes with the supplied sudo password', async () => {
    const [result] = await runMcpCommands(['whoami'], ['--sudoPassword=secret']);
    expect(result.result?.isError).not.toBe(true);
    expect(result.result.content[0].text.trim()).toBe('root');
  }, 60000);
});
