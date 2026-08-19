import { spawn } from 'child_process';
import { generateKeyPairSync } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { Server as SSHServer } from 'ssh2';

const testServerPath = join(process.cwd(), 'src', 'index.ts');

function listen(server: SSHServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('SSH test server did not expose a TCP port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: SSHServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

describe('MCP server connection lifecycle', () => {
  it('shares one connection manager across concurrent cold-start tool calls', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' });
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'ssh-mcp-connection-'));
    const privateKeyPath = join(temporaryDirectory, 'id_rsa');
    await writeFile(privateKeyPath, privateKeyPem);
    let connectionCount = 0;
    const sshServer = new SSHServer({
      hostKeys: [privateKeyPem],
    }, client => {
      connectionCount += 1;
      client.on('authentication', context => context.accept());
      client.on('ready', () => {
        client.on('session', accept => {
          const session = accept();
          session.on('exec', (acceptExec, _rejectExec, info) => {
            const stream = acceptExec();
            stream.write(`${info.command}\n`);
            stream.exit(0);
            stream.end();
          });
        });
      });
    });
    const port = await listen(sshServer);
    const child = spawn(process.execPath, [
      testServerPath,
      '--host=127.0.0.1',
      `--port=${port}`,
      '--user=test',
      `--key=${privateKeyPath}`,
      '--timeout=10000',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SSH_MCP_TEST: '1' },
    });

    try {
      const responses = await new Promise<any[]>((resolve, reject) => {
        const expectedResponses = 5;
        const received: any[] = [];
        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => {
          reject(new Error(
            `MCP server response timeout after ${received.length} responses and ${connectionCount} SSH connections: ${stderr}`,
          ));
        }, 15000);

        child.stderr.on('data', data => {
          stderr += data.toString();
        });
        child.on('error', error => {
          clearTimeout(timeout);
          reject(error);
        });
        child.on('exit', code => {
          if (received.length < expectedResponses && code !== null) {
            clearTimeout(timeout);
            reject(new Error(`MCP server exited with code ${code}: ${stderr}`));
          }
        });
        child.stdout.on('data', data => {
          stdout += data.toString();
          const lines = stdout.split('\n');
          stdout = lines.pop() || '';
          for (const line of lines) {
            let message: any;
            try {
              message = JSON.parse(line);
            } catch {
              continue;
            }

            if (message.id === 0) {
              for (let id = 1; id <= expectedResponses; id += 1) {
                child.stdin.write(JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  method: 'tools/call',
                  params: { name: 'exec', arguments: { command: `echo command-${id}` } },
                }) + '\n');
              }
            } else if (typeof message.id === 'number' && message.id > 0) {
              received.push(message);
              if (received.length === expectedResponses) {
                clearTimeout(timeout);
                resolve(received);
              }
            }
          }
        });

        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            capabilities: {},
            clientInfo: { name: 'connection-test', version: '1' },
            protocolVersion: '0.1.0',
          },
        }) + '\n');
      });

      expect(responses).toHaveLength(5);
      expect(responses.every(response => response.error === undefined)).toBe(true);
      expect(connectionCount).toBe(1);
    } finally {
      child.kill();
      await close(sshServer);
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }, 30000);
});
