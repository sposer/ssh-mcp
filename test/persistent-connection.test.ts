import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SSHConnectionManager, execSshCommandWithConnection } from '../src/index';
import { nativeTests } from './setup';

const liveLinux = nativeTests && Boolean(process.env.SSH_MCP_TEST_CONTAINER);
const config = {
  host: process.env.SSH_HOST || '127.0.0.1',
  port: Number(process.env.SSH_PORT || 2222),
  username: process.env.SSH_USER || 'test',
  password: process.env.SSH_PASSWORD || 'secret',
};

describe.skipIf(!liveLinux)('persistent execution public API', () => {
  let manager: SSHConnectionManager;
  beforeEach(() => { manager = new SSHConnectionManager(config); });
  afterEach(() => manager.close());

  it('reuses the manager for concurrent and sequential command results', async () => {
    await manager.connect();
    const connection = manager.getConnection();
    const commands = ['printf first', 'printf second', 'printf third'];
    const results = await Promise.all(commands.map(command => execSshCommandWithConnection(manager, command)));
    expect(results.map(result => result.content)).toEqual(['first', 'second', 'third'].map(text => [{ type: 'text', text }]));
    expect((await execSshCommandWithConnection(manager, 'printf next')).content).toEqual([{ type: 'text', text: 'next' }]);
    expect(manager.getConnection()).toBe(connection);
  }, 30000);

  it('returns command failure as a result and keeps stderr warnings successful without closing the manager', async () => {
    expect((await execSshCommandWithConnection(manager, 'exit 7')).isError).toBe(true);
    expect((await execSshCommandWithConnection(manager, 'printf warning >&2')).isError).not.toBe(true);
    expect((await execSshCommandWithConnection(manager, 'printf recovery')).content).toEqual([{ type: 'text', text: 'recovery' }]);
    expect(manager.isConnected()).toBe(true);
  }, 30000);

  it('permits execution after the caller explicitly closes and reopens its manager', async () => {
    await execSshCommandWithConnection(manager, 'printf first');
    manager.close();
    expect((await execSshCommandWithConnection(manager, 'printf reopened')).content).toEqual([{ type: 'text', text: 'reopened' }]);
  }, 30000);
});
