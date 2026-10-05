import { spawn } from 'child_process';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import {
  createSudoExecution,
  resolveRuntimeConfig,
  validateConfig,
} from '../src/index';

const testServerPath = join(process.cwd(), 'src', 'index.ts');
const configEnvironmentNames = [
  'SSH_MCP_HOST',
  'SSH_MCP_PORT',
  'SSH_MCP_USER',
  'SSH_MCP_PASSWORD',
  'SSH_MCP_KEY',
  'SSH_MCP_SU_PASSWORD',
  'SSH_MCP_SUDO_PASSWORD',
  'SSH_MCP_TIMEOUT',
  'SSH_MCP_MAX_CHARS',
  'SSH_MCP_DISABLE_SUDO',
  'SSH_MCP_STATE_DIR',
  'SSH_MCP_CLEANUP_AGE',
] as const;

function createChildEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const name of configEnvironmentNames) {
    delete environment[name];
  }
  return { ...environment, SSH_MCP_TEST: '1', ...overrides };
}

function callServerWithConfiguration(
  environment: NodeJS.ProcessEnv,
  request: Record<string, unknown>,
  serverArguments: string[] = [],
): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [testServerPath, ...serverArguments], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: createChildEnvironment(environment),
    });
    let stdout = '';
    let stderr = '';
    const startupTimeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout: ${stderr}`));
    }, 10000);

    const initializeRequest = {
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: { name: 'config-test', version: '1' },
        protocolVersion: '0.1.0',
      },
    };
    child.stdout.on('data', data => {
      stdout += data.toString();
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        try {
          const message = JSON.parse(line);
          if (message.id === 0) {
            child.stdin.write(JSON.stringify(request) + '\n');
          } else if (message.id === 1) {
            clearTimeout(startupTimeout);
            child.kill();
            resolve(message);
          }
        } catch {
          // Ignore non-JSON output from the child process.
        }
      }
    });

    child.stderr.on('data', data => {
      stderr += data.toString();
    });
    child.on('error', error => {
      clearTimeout(startupTimeout);
      reject(error);
    });
    child.on('exit', code => {
      if (code && code !== 0) {
        clearTimeout(startupTimeout);
        reject(new Error(`Server exited with code ${code}: ${stderr}`));
      }
    });

    setTimeout(() => {
      child.stdin.write(JSON.stringify(initializeRequest) + '\n');
    }, 100);
  });
}

describe('runtime configuration', () => {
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
    });

    expect(config).toEqual({
      host: 'environment-host',
      port: 2222,
      user: 'environment-user',
      password: 'environment-password',
      key: undefined,
      suPassword: 'environment-su-password',
      sudoPassword: 'environment-sudo-password',
      timeout: 30000,
      maxChars: Infinity,
      disableSudo: true,
      stateDir: undefined,
      cleanupAge: 86400000,
    });
  });

  it('uses explicit CLI authentication without mixing in environment authentication', () => {
    const config = resolveRuntimeConfig(
      { host: 'cli-host', user: 'cli-user', key: '/cli/key' },
      {
        SSH_MCP_HOST: 'environment-host',
        SSH_MCP_USER: 'environment-user',
        SSH_MCP_PASSWORD: 'environment-password',
      },
    );

    expect(config.host).toBe('cli-host');
    expect(config.user).toBe('cli-user');
    expect(config.key).toBe('/cli/key');
    expect(config.password).toBeUndefined();
  });

  it('allows an explicit empty CLI credential to suppress inherited authentication', () => {
    const config = resolveRuntimeConfig(
      { password: '' },
      { SSH_MCP_PASSWORD: 'environment-password', SSH_MCP_KEY: '/environment/key' },
    );

    expect(config.password).toBeUndefined();
    expect(config.key).toBeUndefined();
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
      SSH_MCP_STATE_DIR: '~/custom/tasks', SSH_MCP_CLEANUP_AGE: '3600000',
    })).toMatchObject({ stateDir: '~/custom/tasks', cleanupAge: 3600000 });
    const config = resolveRuntimeConfig({ stateDir: '~/other/tasks', cleanupAge: '0' }, {
      SSH_MCP_STATE_DIR: '~/custom/tasks', SSH_MCP_CLEANUP_AGE: '3600000',
    });
    expect(config).toMatchObject({ stateDir: '~/other/tasks', cleanupAge: 0 });
    expect(() => validateConfig({ ...config, host: 'host', user: 'user' })).not.toThrow();
  });

  it('wires environment configuration into the server startup path', async () => {
    const response = await callServerWithConfiguration(
      {
        SSH_MCP_HOST: '127.0.0.1',
        SSH_MCP_USER: 'test',
        SSH_MCP_PASSWORD: 'synthetic-password',
        SSH_MCP_MAX_CHARS: '5',
      },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'exec', arguments: { command: '123456' } },
      },
    );

    expect(response.result?.isError).toBe(true);
  });

  it('does not register sudo-exec when disabled through the environment', async () => {
    const response = await callServerWithConfiguration(
      {
        SSH_MCP_HOST: '127.0.0.1',
        SSH_MCP_USER: 'test',
        SSH_MCP_DISABLE_SUDO: 'true',
      },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    );
    const toolNames = response.result?.tools?.map((tool: { name: string }) => tool.name);

    expect(toolNames).toContain('exec');
    expect(toolNames).not.toContain('sudo-exec');
  });
});

describe('sudo credential handling', () => {
  it('sends the sudo password through stdin instead of the remote command', () => {
    const execution = createSudoExecution("printf '%s' test", "synthetic'password");

    expect(execution.command).toContain('sudo -p "" -S');
    expect(execution.command).not.toContain("synthetic'password");
    expect(execution.stdin).toBe("synthetic'password\n");
  });
});
