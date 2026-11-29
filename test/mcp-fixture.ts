import { spawn } from 'child_process';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, type RuntimeConfig } from '../src/index';
import type { ExecutionOutcome, RemoteSession } from '../src/remote';

export async function connectMcpServer(
  config: RuntimeConfig,
  run: (command: string, options: NonNullable<Parameters<RemoteSession['execute']>[2]> & { waitMs: number }) => Promise<ExecutionOutcome>,
  wait: RemoteSession['wait'] = async taskId => { throw new Error(`Unknown task: ${taskId}`); },
  transfer: RemoteSession['transfer'] = async request => { throw new Error(`Unexpected ${request.direction}`); },
): Promise<Client> {
  const server = createServer(config, {
    execute: (command, waitMs, options) => run(command, { ...options, waitMs }),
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

export async function startMcpServer(args: string[], environment: NodeJS.ProcessEnv = process.env): Promise<Client> {
  // decision: own the child and reuse the SDK's stream transport; not StdioClientTransport because SDK 1.17.5 cannot request windowsHide and close() does not wait for process exit.
  const child = spawn(process.execPath, [join(process.cwd(), 'src', 'index.ts'), ...args], {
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
