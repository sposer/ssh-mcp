import { describe, it, expect } from 'bun:test';
import { execSshCommand } from '../src/index';
import { nativeTests } from './setup';

const host = process.env.SSH_HOST || '127.0.0.1';
const port = Number(process.env.SSH_PORT || 2222);
const username = process.env.SSH_USER || 'test';
const password = process.env.SSH_PASSWORD || 'secret';

describe.skipIf(!nativeTests || !process.env.SSH_MCP_TEST_CONTAINER || !process.env.SSH_HOST)('ssh smoke', () => {
  it('executes echo ok', async () => {
    const result = await execSshCommand({ host, port, username, password }, 'echo ok');
    expect(result.content).toEqual([{ type: 'text', text: 'ok\n' }]);
  }, 20000);
});
