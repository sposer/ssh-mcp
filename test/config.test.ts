import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { startMcpServer } from './mcp-fixture';
import { nativeTests } from './setup';
import {
  createSshConfig,
  createSudoExecution,
  resolveRuntimeConfig,
  validateConfig,
} from '../src/index';

const configEnvironmentNames = [
  'SSH_MCP_HOST',
  'SSH_MCP_PORT',
  'SSH_MCP_USER',
  'SSH_MCP_PASSWORD',
  'SSH_MCP_KEY',
  'SSH_MCP_PASSPHRASE',
  'SSH_MCP_SU_PASSWORD',
  'SSH_MCP_SUDO_PASSWORD',
  'SSH_MCP_TIMEOUT',
  'SSH_MCP_MAX_CHARS',
  'SSH_MCP_DISABLE_SUDO',
  'SSH_MCP_STATE_DIR',
  'SSH_MCP_CLEANUP_AGE',
  'SSH_MCP_RESULT_AGE',
] as const;

function createChildEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of configEnvironmentNames) {
    delete environment[name];
  }
  return { ...environment, SSH_MCP_TEST: '1', ...overrides };
}

describe('runtime configuration', () => {
  it('defaults to a short wait window and one day of result retention while permitting unlimited waiting', () => {
    expect(resolveRuntimeConfig({}, {})).toMatchObject({ timeout: 10000, resultAge: 86400000 });
    const config = resolveRuntimeConfig({ host: 'host', user: 'user', timeout: '0' }, {});
    expect(config.timeout).toBe(0);
    expect(() => validateConfig(config)).not.toThrow();
  });

  it('loads startup configuration from environment variables', () => {
    const config = resolveRuntimeConfig({}, {
      SSH_MCP_HOST: 'environment-host',
      SSH_MCP_PORT: '2222',
      SSH_MCP_USER: 'environment-user',
      SSH_MCP_PASSWORD: 'environment-password',
      SSH_MCP_SU_PASSWORD: 'environment-su-password',
      SSH_MCP_SUDO_PASSWORD: 'environment-sudo-password',
      SSH_MCP_TIMEOUT: '30000',
      SSH_MCP_MAX_CHARS: 'none',
      SSH_MCP_DISABLE_SUDO: 'true',
      SSH_MCP_RESULT_AGE: '7200000',
    });

    expect(config).toEqual({
      host: 'environment-host',
      port: 2222,
      user: 'environment-user',
      password: 'environment-password',
      key: undefined,
      passphrase: undefined,
      suPassword: 'environment-su-password',
      sudoPassword: 'environment-sudo-password',
      timeout: 30000,
      maxChars: Infinity,
      disableSudo: true,
      stateDir: undefined,
      cleanupAge: 86400000,
      resultAge: 7200000,
    });
  });

  it('uses explicit CLI authentication without mixing in environment authentication', () => {
    const config = resolveRuntimeConfig(
      { host: 'cli-host', user: 'cli-user', key: '/cli/key' },
      {
        SSH_MCP_HOST: 'environment-host',
        SSH_MCP_USER: 'environment-user',
        SSH_MCP_PASSWORD: 'environment-password',
        SSH_MCP_PASSPHRASE: 'environment-passphrase',
      },
    );

    expect(config.host).toBe('cli-host');
    expect(config.user).toBe('cli-user');
    expect(config.key).toBe('/cli/key');
    expect(config.password).toBeUndefined();
    expect(config.passphrase).toBe('environment-passphrase');
  });

  it('resolves key passphrase overrides and suppresses inherited passphrase outside key auth', () => {
    expect(resolveRuntimeConfig(
      { key: '/cli/key', passphrase: 'cli-passphrase' },
      { SSH_MCP_PASSPHRASE: 'environment-passphrase' },
    )).toMatchObject({ key: '/cli/key', passphrase: 'cli-passphrase' });

    expect(resolveRuntimeConfig(
      { key: '/cli/key', passphrase: '' },
      { SSH_MCP_PASSPHRASE: 'environment-passphrase' },
    )).toMatchObject({ key: '/cli/key', passphrase: undefined });

    expect(resolveRuntimeConfig(
      { password: 'cli-password' },
      { SSH_MCP_KEY: '/environment/key', SSH_MCP_PASSPHRASE: 'environment-passphrase' },
    )).toMatchObject({ password: 'cli-password', key: undefined, passphrase: undefined });

    expect(resolveRuntimeConfig(
      { key: '' },
      { SSH_MCP_KEY: '/environment/key', SSH_MCP_PASSPHRASE: 'environment-passphrase' },
    )).toMatchObject({ key: undefined, passphrase: undefined });

    expect(resolveRuntimeConfig(
      {},
      { SSH_MCP_KEY: '/environment/key', SSH_MCP_PASSPHRASE: 'environment-passphrase' },
    )).toMatchObject({ key: '/environment/key', passphrase: 'environment-passphrase' });
  });

  it('allows an explicit empty CLI credential to suppress inherited authentication', () => {
    const config = resolveRuntimeConfig(
      { password: '' },
      {
        SSH_MCP_PASSWORD: 'environment-password',
        SSH_MCP_KEY: '/environment/key',
        SSH_MCP_PASSPHRASE: 'environment-passphrase',
      },
    );

    expect(config.password).toBeUndefined();
    expect(config.key).toBeUndefined();
    expect(config.passphrase).toBeUndefined();
  });

  it('loads private key material and passphrase only when key authentication is selected', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-config-'));
    const keyPath = join(directory, 'id_ed25519');
    try {
      await writeFile(keyPath, 'synthetic-private-key');

      const keyConfig = await createSshConfig(resolveRuntimeConfig(
        { host: 'example.com', user: 'test', key: keyPath },
        { SSH_MCP_PASSPHRASE: 'synthetic-passphrase' },
      ));
      expect(keyConfig).toMatchObject({
        host: 'example.com',
        port: 22,
        username: 'test',
        privateKey: 'synthetic-private-key',
        passphrase: 'synthetic-passphrase',
      });
      expect(keyConfig.password).toBeUndefined();

      const passwordConfig = await createSshConfig(resolveRuntimeConfig(
        { host: 'example.com', user: 'test', password: 'synthetic-password', key: keyPath },
        { SSH_MCP_PASSPHRASE: 'synthetic-passphrase' },
      ));
      expect(passwordConfig).toMatchObject({
        host: 'example.com',
        port: 22,
        username: 'test',
        password: 'synthetic-password',
      });
      expect(passwordConfig.privateKey).toBeUndefined();
      expect(passwordConfig.passphrase).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('treats empty environment values as missing and validates boolean values strictly', () => {
    const config = resolveRuntimeConfig({}, {
      SSH_MCP_HOST: '',
      SSH_MCP_USER: '',
      SSH_MCP_DISABLE_SUDO: '0',
    });

    expect(config.host).toBeUndefined();
    expect(config.user).toBeUndefined();
    expect(config.disableSudo).toBe(false);
    expect(resolveRuntimeConfig(
      { disableSudo: null },
      { SSH_MCP_DISABLE_SUDO: 'false' },
    ).disableSudo).toBe(true);
    expect(() => resolveRuntimeConfig({}, { SSH_MCP_DISABLE_SUDO: 'yes' })).toThrow();
  });

  it('rejects invalid required and numeric configuration', () => {
    expect(() => validateConfig(resolveRuntimeConfig({}, {}))).toThrow();
    for (const argumentsConfig of [
      { port: '22invalid' }, { port: '22.5' }, { port: '0' },
      { timeout: '-1' }, { timeout: 'invalid' },
      { cleanupAge: '-1' }, { cleanupAge: 'invalid' },
      { resultAge: '0' }, { resultAge: '-1' }, { resultAge: 'invalid' },
      { resultAge: '1.5' }, { resultAge: 'Infinity' },
    ]) {
      expect(() => validateConfig(resolveRuntimeConfig({ host: 'host', user: 'user', ...argumentsConfig }, {}))).toThrow();
    }
    expect(resolveRuntimeConfig(
      { host: 'host', user: 'user', timeout: '1e3', maxChars: '10invalid' },
      {},
    )).toMatchObject({ timeout: 1000, maxChars: 1000 });
  });

  it('uses CLI retention settings over the environment and permits disabling old-instance cleanup', () => {
    expect(resolveRuntimeConfig({}, {
      SSH_MCP_STATE_DIR: '~/custom/tasks', SSH_MCP_CLEANUP_AGE: '3600000', SSH_MCP_RESULT_AGE: '7200000',
    })).toMatchObject({ stateDir: '~/custom/tasks', cleanupAge: 3600000, resultAge: 7200000 });
    const config = resolveRuntimeConfig({ stateDir: '~/other/tasks', cleanupAge: '0', resultAge: '60000' }, {
      SSH_MCP_STATE_DIR: '~/custom/tasks', SSH_MCP_CLEANUP_AGE: '3600000', SSH_MCP_RESULT_AGE: '7200000',
    });
    expect(config).toMatchObject({ stateDir: '~/other/tasks', cleanupAge: 0, resultAge: 60000 });
    expect(() => validateConfig({ ...config, host: 'host', user: 'user' })).not.toThrow();
  });

  it.skipIf(!nativeTests)('wires environment configuration into the real stdio startup without opening SSH', async () => {
    const client = await startMcpServer([], createChildEnvironment({
      SSH_MCP_HOST: '127.0.0.1',
      SSH_MCP_USER: 'test',
      SSH_MCP_PASSWORD: 'synthetic-password',
      SSH_MCP_MAX_CHARS: '5',
      SSH_MCP_DISABLE_SUDO: 'true',
    }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name).sort()).toEqual(['download', 'exec', 'upload', 'wait']);
      for (const name of ['upload', 'download']) expect(tools.find(tool => tool.name === name)!.inputSchema.properties).not.toHaveProperty('sudo');
      expect((await client.callTool({ name: 'exec', arguments: { command: '123456' } })).isError).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe('sudo credential handling', () => {
  it('sends the sudo password through stdin instead of the remote command', () => {
    const execution = createSudoExecution("printf '%s' test", "synthetic'password");

    expect(execution.command).not.toContain("synthetic'password");
    expect(execution.stdin).toBe("synthetic'password\n");
  });
});
