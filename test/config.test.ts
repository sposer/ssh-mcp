import { mkdtemp, rm, writeFile } from 'fs/promises';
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

  it('reads the --config target file and resolves key paths against its directory', async () => {
    await withDirectory(async directory => {
      const path = join(directory, 'targets.json');
      await writeFile(path, '\uFEFF' + JSON.stringify({ targets: { web: { ...target, key: 'keys/id_ed25519' } } }));
      const config = await readConfig([`--config=${path}`]);
      expect(config.targets.web.key).toBe(join(directory, 'keys', 'id_ed25519'));

      for (const args of [[], ['--config='], [`--config=${path}`, `--config=${path}`], [`--config=${path}`, '--host=example.com'], [`--config=${join(directory, 'missing.json')}`]]) {
        await expect(readConfig(args)).rejects.toThrow();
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

  it.skipIf(!nativeTests)('wires the target file into the real stdio startup without opening SSH', async () => {
    const client = await startMcpServer({
      maxChars: 5,
      targets: { web: { host: '127.0.0.1', user: 'test', passwordEnv: 'SSH_MCP_TEST_PASSWORD', disableSudo: true } },
    }, { ...process.env, SSH_MCP_TEST_PASSWORD: 'synthetic-password' });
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
