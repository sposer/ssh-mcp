import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { startMcpServer } from './mcp-fixture';
import { nativeTests } from './setup';
import {
  createSshConfig,
  createSudoExecution,
  parseConfig,
  readConfig,
} from '../src/index';

const target = { host: 'example.com', user: 'test' };

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-mcp-config-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('runtime configuration', () => {
  it('applies server and target defaults', () => {
    expect(parseConfig({ targets: { web: target } }, process.cwd())).toEqual({
      timeout: 10000,
      maxChars: 1000,
      cleanupAge: 86400000,
      resultAge: 86400000,
      targets: { web: { host: 'example.com', port: 22, user: 'test', disableSudo: false } },
    });
  });

  it('permits unlimited waits, unlimited command length and disabled old-instance cleanup', () => {
    expect(parseConfig({ timeout: 0, maxChars: 0, cleanupAge: 0, targets: { web: target } }, process.cwd()))
      .toMatchObject({ timeout: 0, maxChars: Infinity, cleanupAge: 0 });
  });

  it('rejects missing targets, invalid values, inline secrets and conflicting authentication', () => {
    const targets = { web: target };
    for (const input of [
      {}, { targets: {} }, { targets: { '': target } }, { targets: { web: { host: 'example.com' } } },
      { targets: { web: { ...target, port: 0 } } }, { targets: { web: { ...target, port: 22.5 } } },
      { targets: { web: { ...target, port: '22' } } }, { targets: { web: { ...target, password: 'secret' } } },
      { targets: { web: { ...target, key: 'id_ed25519', passwordEnv: 'PASSWORD' } } },
      { targets: { web: { ...target, passphraseEnv: 'PASSPHRASE' } } },
      { timeout: -1, targets }, { timeout: 2147483648, targets }, { maxChars: -1, targets },
      { cleanupAge: -1, targets }, { resultAge: 0, targets }, { resultAge: 1.5, targets }, { host: 'example.com', targets },
    ]) {
      expect(() => parseConfig(input, process.cwd())).toThrow();
    }
  });

  it('uses an explicit target file instead of legacy settings or the cwd file', async () => {
    await withDirectory(async directory => {
      const configDirectory = join(directory, 'config');
      await mkdir(configDirectory);
      await writeFile(join(configDirectory, 'custom.json'), '\uFEFF' + JSON.stringify({ targets: { web: { ...target, key: 'keys/id_ed25519' } } }));
      await writeFile(join(directory, 'targets.json'), JSON.stringify({ targets: { fallback: target } }));
      const environment = { SSH_MCP_HOST: 'legacy.example.com', SSH_MCP_USER: 'legacy' };
      const config = await readConfig(['--config=config/custom.json'], environment, directory);
      expect(Object.keys(config.targets)).toEqual(['web']);
      expect(config.targets.web.key).toBe(join(configDirectory, 'keys', 'id_ed25519'));

      for (const args of [
        ['--config'], ['--config='], ['--config=config/custom.json', '--config=config/custom.json'],
        ['--config=config/custom.json', '--host=example.com'], ['--config=missing.json'],
      ]) {
        await expect(readConfig(args, environment, directory)).rejects.toThrow();
      }
    });
  });

  it('defaults to the cwd target file even when a legacy credential is present', async () => {
    await withDirectory(async directory => {
      const path = join(directory, 'targets.json');
      const environment = { SSH_MCP_PASSWORD: 'synthetic-password' };
      await expect(readConfig([], environment, directory)).rejects.toThrow(path);
      await writeFile(path, JSON.stringify({ targets: { web: { ...target, passwordEnv: 'SSH_MCP_PASSWORD' } } }));
      const config = await readConfig([], environment, directory);
      expect(config.targets.web).toMatchObject({ ...target, passwordEnv: 'SSH_MCP_PASSWORD' });
    });
  });

  it('uses legacy single-target settings instead of a cwd file and keeps legacy defaults and overrides', async () => {
    await withDirectory(async directory => {
      await writeFile(join(directory, 'targets.json'), JSON.stringify({ targets: { fallback: target } }));
      const cliOnly = await readConfig(['--host=cli.example.com', '--user=cli'], {}, directory);
      expect(Object.values(cliOnly.targets)).toMatchObject([{ host: 'cli.example.com', user: 'cli', port: 22 }]);

      const environment = {
        SSH_MCP_HOST: 'legacy.example.com', SSH_MCP_USER: 'legacy', SSH_MCP_PORT: '2222',
        SSH_MCP_KEY: 'keys/inherited', SSH_MCP_PASSWORD: 'synthetic-password', SSH_MCP_PASSPHRASE: 'synthetic-passphrase',
        SSH_MCP_SU_PASSWORD: 'synthetic-su-password', SSH_MCP_SUDO_PASSWORD: 'synthetic-sudo-password',
        SSH_MCP_STATE_DIR: '~/state', SSH_MCP_RESULT_AGE: '12345', SSH_MCP_DISABLE_SUDO: 'false',
      };
      const inherited = await readConfig([], environment, directory);
      expect(Object.values(inherited.targets)).toEqual([{
        host: 'legacy.example.com', user: 'legacy', port: 2222, stateDir: '~/state', disableSudo: false,
        passwordEnv: 'SSH_MCP_PASSWORD', suPasswordEnv: 'SSH_MCP_SU_PASSWORD', sudoPasswordEnv: 'SSH_MCP_SUDO_PASSWORD',
        key: undefined, passphraseEnv: undefined,
      }]);
      expect(inherited).toMatchObject({ timeout: 10000, maxChars: 1000, cleanupAge: 86400000, resultAge: 12345 });

      const flagged = await readConfig([
        '--host=cli.example.com', '--key=keys/client', '--timeout=0', '--maxChars=none', '--cleanupAge=0', '--disableSudo',
      ], environment, directory);
      expect(Object.values(flagged.targets)).toHaveLength(1);
      expect(Object.values(flagged.targets)[0]).toMatchObject({
        host: 'cli.example.com', user: 'legacy', port: 2222, disableSudo: true,
        key: join(directory, 'keys', 'client'), passphraseEnv: 'SSH_MCP_PASSPHRASE', passwordEnv: undefined,
      });
      expect(flagged).toMatchObject({ timeout: 0, maxChars: Infinity, cleanupAge: 0, resultAge: 12345 });
    });
  });

  it('does not fall back from invalid legacy configuration or accept secrets on the command line', async () => {
    await withDirectory(async directory => {
      await writeFile(join(directory, 'targets.json'), JSON.stringify({ targets: { web: target } }));
      await expect(readConfig([], { SSH_MCP_HOST: 'legacy.example.com' }, directory)).rejects.toThrow('SSH_MCP_USER');
      const environment = { SSH_MCP_HOST: 'legacy.example.com', SSH_MCP_USER: 'legacy' };
      for (const args of [['--unknown=value'], ['--host'], ['--port=0'], ['--timeout=-1']]) {
        await expect(readConfig(args, environment, directory)).rejects.toThrow();
      }
      for (const [flag, variable] of [
        ['password', 'SSH_MCP_PASSWORD'], ['passphrase', 'SSH_MCP_PASSPHRASE'],
        ['suPassword', 'SSH_MCP_SU_PASSWORD'], ['sudoPassword', 'SSH_MCP_SUDO_PASSWORD'],
      ]) {
        const message = await readConfig([`--${flag}=synthetic-secret`], environment, directory)
          .then(() => '', (error: Error) => error.message);
        expect(message).toContain(variable);
        expect(message).not.toContain('synthetic-secret');
      }
    });
  });

  it('loads referenced secrets and key material only when a target connects', async () => {
    await withDirectory(async directory => {
      const keyPath = join(directory, 'id_ed25519');
      await writeFile(keyPath, 'synthetic-private-key');
      const environment = {
        PASSPHRASE: 'synthetic-passphrase', PASSWORD: 'synthetic-password',
        SU_PASSWORD: 'synthetic-su-password', SUDO_PASSWORD: 'synthetic-sudo-password',
      };
      const { targets } = parseConfig({
        targets: {
          key: { ...target, key: keyPath, passphraseEnv: 'PASSPHRASE', suPasswordEnv: 'SU_PASSWORD', sudoPasswordEnv: 'SUDO_PASSWORD' },
          password: { ...target, port: 2222, passwordEnv: 'PASSWORD' },
          missing: { ...target, passwordEnv: 'MISSING_PASSWORD' },
        },
      }, directory);

      expect(await createSshConfig(targets.key, environment)).toEqual({
        host: 'example.com',
        port: 22,
        username: 'test',
        privateKey: 'synthetic-private-key',
        passphrase: 'synthetic-passphrase',
        suPassword: 'synthetic-su-password',
        sudoPassword: 'synthetic-sudo-password',
      });
      expect(await createSshConfig(targets.password, environment)).toEqual({
        host: 'example.com',
        port: 2222,
        username: 'test',
        password: 'synthetic-password',
        suPassword: undefined,
        sudoPassword: undefined,
      });
      await expect(createSshConfig(targets.missing, environment)).rejects.toThrow();
    });
  });

  it.skipIf(!nativeTests)('starts the real stdio server with only a cwd target file', async () => {
    const client = await startMcpServer({
      maxChars: 5,
      targets: { web: { host: '127.0.0.1', user: 'test', passwordEnv: 'SSH_MCP_PASSWORD', disableSudo: true } },
    }, { ...process.env, SSH_MCP_HOST: undefined, SSH_MCP_USER: undefined, SSH_MCP_PASSWORD: 'synthetic-password' }, 'cwd');
    try {
      const { tools } = await client.listTools();
      expect(tools.map(tool => tool.name).sort()).toEqual(['download', 'exec', 'upload', 'wait']);
      for (const tool of tools) expect(tool.inputSchema.properties).not.toHaveProperty('target');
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
