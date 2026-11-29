import { spawn } from 'child_process';
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { startShellServer } from './ssh-fixture';
import { nativeTests } from './setup';

const testServerPath = join(process.cwd(), 'src', 'index.ts');

describe.skipIf(!nativeTests)('MCP server connection lifecycle', () => {
  it('shares one manager across concurrent cold-start tool calls and removes its idle instance on EOF', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ssh-mcp-connection-'));
    const configPath = join(home, 'targets.json');
    const stateDir = join(home, 'tasks');
    let connectionCount = 0;
    const sshServer = await startShellServer({ home, onConnection: () => { connectionCount += 1; } });
    await writeFile(join(home, 'id_rsa'), sshServer.privateKeyPem);
    await writeFile(configPath, JSON.stringify({
      timeout: 60000,
      targets: { local: { host: '127.0.0.1', port: sshServer.port, user: 'test', key: 'id_rsa', stateDir } },
    }));
    const child = spawn(process.execPath, [testServerPath, `--config=${configPath}`], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, SSH_MCP_TEST: '1' },
    });
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    try {
      const responses = await new Promise<any[]>((resolve, reject) => {
        const expectedResponses = 5;
        const received: any[] = [];
        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => reject(new Error(`MCP response timeout: ${stderr}`)), 60000);
        child.stderr.on('data', data => { stderr += data.toString(); });
        child.on('error', error => { clearTimeout(timeout); reject(error); });
        child.on('exit', code => {
          if (received.length < expectedResponses) {
            clearTimeout(timeout);
            reject(new Error(`MCP exited with code ${code}: ${stderr}`));
          }
        });
        child.stdout.on('data', data => {
          stdout += data.toString();
          const lines = stdout.split('\n');
          stdout = lines.pop() || '';
          for (const line of lines) {
            let message: any;
            try { message = JSON.parse(line); } catch { continue; }
            if (message.id === 0) {
              for (let id = 1; id <= expectedResponses; id += 1) {
                child.stdin.write(JSON.stringify({
                  jsonrpc: '2.0', id, method: 'tools/call',
                  params: { name: 'exec', arguments: { command: `echo command-${id}` } },
                }) + '\n');
              }
            } else if (typeof message.id === 'number' && message.id > 0) {
              received.push(message);
              if (received.length === expectedResponses) { clearTimeout(timeout); resolve(received); }
            }
          }
        });
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: 0, method: 'initialize',
          params: { capabilities: {}, clientInfo: { name: 'connection-test', version: '1' }, protocolVersion: '0.1.0' },
        }) + '\n');
      });
      expect(responses.every(response => response.error === undefined && response.result?.isError !== true)).toBe(true);
      expect(connectionCount).toBe(1);
      child.stdin.end();
      expect(await closed).toBe(0);
      expect((await readdir(stateDir, { withFileTypes: true })).filter(entry => entry.isDirectory())).toHaveLength(0);
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
      await sshServer.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 90000);
});
