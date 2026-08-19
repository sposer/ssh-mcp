import { describe, expect, it } from 'bun:test';
import { spawn } from 'child_process';
import { join } from 'path';

const testServerPath = join(process.cwd(), 'src', 'index.ts');
const RESPONSE_TIMEOUT = 10000;

function callExec(command: string, maxChars?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const serverArguments = [
      testServerPath,
      '--host=127.0.0.1',
      '--port=1',
      '--user=test',
      '--password=secret',
      '--timeout=100',
    ];
    if (maxChars !== undefined) {
      serverArguments.push(`--maxChars=${maxChars}`);
    }

    const child = spawn(process.execPath, serverArguments, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SSH_MCP_TEST: '1' },
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Server response timeout: ${stderr}`));
    }, RESPONSE_TIMEOUT);

    const finish = (result: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.kill();
      resolve(result);
    };

    child.stdout.on('data', data => {
      stdout += data.toString();
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        try {
          const message = JSON.parse(line);
          if (message.id === 0) {
            child.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'exec', arguments: { command } },
            }) + '\n');
          } else if (message.id === 1) {
            finish(message);
          }
        } catch {
          // Ignore non-JSON output from the child process.
        }
      }
    });
    child.stderr.on('data', data => {
      stderr += data.toString();
    });
    child.on('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('exit', code => {
      if (!settled && code && code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`Server exited with code ${code}: ${stderr}`));
      }
    });

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'max-chars-test', version: '1' },
        protocolVersion: '0.1.0',
      },
    }) + '\n');
  });
}

function responseText(response: any): string {
  return response.result?.content?.[0]?.text ?? response.error?.message ?? '';
}

describe('maxChars CLI configuration', () => {
  it('rejects commands over the default 1000-character limit', async () => {
    const response = await callExec('echo ' + 'x'.repeat(1000));

    expect(responseText(response)).toContain('Command is too long (max 1000 characters)');
  });

  it('respects a custom positive limit', async () => {
    const response = await callExec('echo ' + 'x'.repeat(50), '50');

    expect(responseText(response)).toContain('Command is too long (max 50 characters)');
  });

  it('removes the limit with maxChars=none', async () => {
    const response = await callExec('echo ' + 'x'.repeat(10000), 'none');

    expect(responseText(response)).not.toContain('Command is too long');
  });

  it('removes the limit with maxChars=0', async () => {
    const response = await callExec('echo ' + 'x'.repeat(10000), '0');

    expect(responseText(response)).not.toContain('Command is too long');
  });

  it('falls back to the default limit for invalid values', async () => {
    const response = await callExec('echo ' + 'x'.repeat(1000), 'invalid');

    expect(responseText(response)).toContain('Command is too long (max 1000 characters)');
  });
});
