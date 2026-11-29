import { spawn } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, type Execution, type RuntimeConfig } from '../src/index';
import type { ExecutionOutcome } from '../src/remote';

export async function connectMcpServer(
  config: RuntimeConfig,
  run: (command: string, options: NonNullable<Parameters<Execution['execute']>[3]> & { target: string; waitMs: number }) => Promise<ExecutionOutcome>,
  wait: Execution['wait'] = async taskId => { throw new Error(`Unknown task: ${taskId}`); },
  transfer: Execution['transfer'] = async (_target, request) => { throw new Error(`Unexpected ${request.direction}`); },
): Promise<Client> {
  const server = createServer(config, {
    execute: (target, command, waitMs, options = {}) => run(command, { ...options, target, waitMs }),
    wait,
    transfer,
  });
  const client = new Client({ name: 'ssh-mcp-test', version: '1' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  } catch (error) {
    await client.close();
    await server.close();
    throw error;
  }
}

// Writes the target file for one server process and removes it when the client closes.
export async function startMcpServer(
  config: unknown, environment: NodeJS.ProcessEnv = process.env, source: 'explicit' | 'cwd' = 'explicit',
): Promise<Client> {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-targets-'));
  const configPath = join(directory, 'targets.json');
  await writeFile(configPath, JSON.stringify(config));
  const args = [join(process.cwd(), 'src', 'index.ts')];
  if (source === 'explicit') args.push(`--config=${configPath}`);
  // decision: own the child and reuse the SDK's stream transport; not StdioClientTransport because SDK 1.17.5 cannot request windowsHide and close() does not wait for process exit.
  const child = spawn(process.execPath, args, {
    cwd: source === 'cwd' ? directory : undefined,
    env: { ...environment, SSH_MCP_TEST: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const transport = new StdioServerTransport(child.stdout, child.stdin);
  const client = new Client({ name: 'ssh-mcp-test', version: '1' }, { capabilities: {} });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data.toString(); });
  child.on('error', error => { transport.onerror?.(error); });
  child.stdin.on('error', error => { transport.onerror?.(error); });
  const closed = new Promise<number | null>(resolve => {
    child.once('close', code => {
      transport.onclose?.();
      resolve(code);
    });
  });
  const closeClient = client.close.bind(client);
  let closing: Promise<void> | undefined;
  client.close = () => closing ??= (async () => {
    let forced = false;
    const timer = setTimeout(() => { forced = true; child.kill(); }, 15000);
    try {
      child.stdin.end();
      const code = await closed;
      if (forced || code !== 0) throw new Error(`MCP fixture exited ${code}${forced ? ' after shutdown timeout' : ''}: ${stderr}`);
    } finally {
      clearTimeout(timer);
      await closeClient();
      await rm(directory, { recursive: true, force: true });
    }
  })();
  try {
    await client.connect(transport, { timeout: 10000 });
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
