import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export async function startMcpServer(args: string[]): Promise<Client> {
  const client = new Client({ name: 'ssh-mcp-test', version: '1' }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), 'src', 'index.ts'), ...args],
    env: { ...process.env, SSH_MCP_TEST: '1' } as Record<string, string>,
    stderr: 'pipe',
  });
  transport.stderr?.resume();
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
