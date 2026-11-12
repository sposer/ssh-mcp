import { describe, expect, it } from 'bun:test';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { parseArgv, resolveRuntimeConfig, sanitizeCommand } from '../src/index';
import { connectMcpServer } from './mcp-fixture';

describe('command validation', () => {
  it('trims commands and accepts the configured boundary', () => {
    expect(sanitizeCommand('  echo hello  ', 10)).toBe('echo hello');
    expect(sanitizeCommand('x'.repeat(1000), 1000)).toBe('x'.repeat(1000));
  });

  it('rejects empty and non-string commands', () => {
    for (const command of ['', '   ', null, undefined, 123]) {
      expect(() => sanitizeCommand(command as string, 1000)).toThrow(McpError);
    }
  });

  for (const [value, limit] of [
    [undefined, 1000], ['50', 50], ['none', Infinity], ['0', Infinity], ['-1', Infinity], ['invalid', 1000],
  ] as const) {
    it(`applies maxChars=${value ?? 'default'} to both MCP tools before execution`, async () => {
      const config = resolveRuntimeConfig(parseArgv(value === undefined ? [] : [`--maxChars=${value}`]), {});
      expect(config.maxChars).toBe(limit);
      const executed: string[] = [];
      const client = await connectMcpServer(config, async command => {
        executed.push(command);
        return { stdout: 'completed', stderr: '', code: 0 };
      });
      try {
        const command = 'x'.repeat(Number.isFinite(limit) ? limit + 1 : 1100);
        for (const name of ['exec', 'sudo-exec']) {
          const result = await client.callTool({ name, arguments: { command } });
          expect(result.isError === true).toBe(Number.isFinite(limit));
        }
        expect(executed).toEqual(Number.isFinite(limit) ? [] : [command, command]);
      } finally {
        await client.close();
      }
    });
  }
});
