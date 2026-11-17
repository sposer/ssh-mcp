import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { describe, expect, it } from 'bun:test';
import { linuxControl } from '../src/linux';
import { parseControlResponse, type ControlRequest, type ControlResponse } from '../src/protocol';
import { nativeTests } from './setup';

const container = process.env.SSH_MCP_TEST_CONTAINER;
const available = nativeTests && (process.platform === 'linux' || Boolean(container));

async function shell(command: string, stdin = ''): Promise<{ stdout: Buffer; code: number }> {
  const child = container
    ? spawn('docker', ['exec', '-i', container, 'sh', '-c', command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    : spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on('data', data => output.push(data));
  child.stderr.on('data', data => errors.push(data));
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  return await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(Buffer.concat(errors).toString() || `Linux controller exited ${code}`));
      else resolve({ stdout: Buffer.concat(output), code });
    });
  });
}

function instance(root: string | undefined, prefix = '') {
  const base: ControlRequest = { action: 'init', instanceId: randomUUID(), stateDir: root, cleanupAge: 86400000 };
  return {
    base,
    async control(action: ControlRequest['action'], fields: Partial<ControlRequest> = {}, stdin = '', commandPrefix = prefix): Promise<ControlResponse> {
      const request = { ...base, ...fields, action };
      const result = parseControlResponse((await shell(commandPrefix + linuxControl(request).command, stdin)).stdout);
      if (result.phase === 'error') throw new Error(result.message);
      if (action === 'init') {
        base.directory = Buffer.from(result.directory!, 'base64').toString();
        base.generation = result.generation;
      }
      return result;
    },
  };
}

async function finished(owner: ReturnType<typeof instance>, taskId: string): Promise<ControlResponse> {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const response = await owner.control('query', { taskId });
    if (response.phase === 'finished' || response.phase === 'unknown') return response;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const diagnostics = await shell(`ls -l '${owner.base.directory}' '${owner.base.directory}/${taskId}'; cat '${owner.base.directory}/terminal' 2>/dev/null; cat '${owner.base.directory}/${taskId}/claim' 2>/dev/null; ps`);
  throw new Error(`Remote task did not finish:\n${diagnostics.stdout.toString()}`);
}

describe.skipIf(!available)('Linux remote task protocol', () => {
  it('resolves default and configured task roots against the remote home', async () => {
    const home = `/tmp/ssh-mcp-${randomUUID()}`;
    try {
      for (const [stateDir, expectedRoot] of [
        [undefined, `${home}/.local/ssh-mcp/tasks`],
        ['~/custom/tasks', `${home}/custom/tasks`],
      ] as const) {
        const owner = instance(stateDir, `HOME='${home}' `);
        try {
          await owner.control('init');
          expect(owner.base.directory).toBe(`${expectedRoot}/${owner.base.instanceId}`);
        } finally {
          if (owner.base.directory) await owner.control('stop');
        }
      }
    } finally {
      await shell(`rm -rf '${home}'`);
    }
  }, 20000);

  it('claims once, preserves byte offsets and exit status, and deletes command/output without enabling replay', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      await owner.control('init');
      const command = `printf x >> '${root}/counter'; awk 'BEGIN { for(i=0;i<23000;i++) printf "中" }'; printf problem >&2; exit 7`;
      await Promise.all([owner.control('start', { taskId, command }), owner.control('start', { taskId, command })]);
      const response = await finished(owner, taskId);
      expect(response.phase).toBe('finished');
      expect(response.code).toBe(7);
      const first = Buffer.from(response.stdout!, 'base64');
      const remainder = await owner.control('query', { taskId, stdoutOffset: first.length });
      expect(Buffer.concat([first, Buffer.from(remainder.stdout!, 'base64')])).toEqual(Buffer.from('中'.repeat(23000)));
      expect(Buffer.from(response.stderr!, 'base64').toString()).toBe('problem');
      const job = `${owner.base.directory}/${taskId}`;
      const marker = `${root}/interrupt-rm-once`;
      const bin = `${root}/bin`;
      const realRm = (await shell('command -v rm')).stdout.toString().trim();
      await shell(`mkdir -p '${bin}'; cat > '${bin}/rm' <<'STUB'
#!/bin/sh
if [ "$1" = "-rf" ] && [ "$2" = "$SSH_MCP_TEST_RM_TARGET" ] && [ -f "$SSH_MCP_TEST_RM_MARKER" ]; then
  "$SSH_MCP_TEST_REAL_RM" -f "$SSH_MCP_TEST_RM_MARKER"
  exit 1
fi
exec "$SSH_MCP_TEST_REAL_RM" "$@"
STUB
chmod +x '${bin}/rm'; touch '${marker}'`);
      const rmPrefix = `PATH='${bin}':"$PATH" SSH_MCP_TEST_RM_TARGET='${job}' SSH_MCP_TEST_RM_MARKER='${marker}' SSH_MCP_TEST_REAL_RM='${realRm}' `;
      await owner.control('clean', { taskId }, '', rmPrefix);
      await shell(`test -f '${job}/result' && test ! -e '${marker}'`);
      await owner.control('clean', { taskId }, '', rmPrefix);
      await shell(`test ! -d '${job}'`);
      const receiptCount = await shell(`grep -Fxc '${taskId}' '${owner.base.directory}/receipts'`);
      expect(Number(receiptCount.stdout.toString().trim())).toBe(1);
      expect((await owner.control('start', { taskId, command })).phase).toBe('cleaned');
      expect((await shell(`cat '${root}/counter'`)).stdout.toString()).toBe('x');
    } finally {
      await shell(`rm -rf '${root}'`);
    }
  }, 30000);

  it('retires missing tasks against late starts while retaining unfinished commands', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    const retiredId = `0000000001-${randomUUID()}`;
    const runningId = `0000000002-${randomUUID()}`;
    const gate = `${root}/gate`;
    let running = false;
    try {
      await owner.control('init');
      expect((await owner.control('clean', { taskId: retiredId })).phase).toBe('cleaned');
      expect((await owner.control('start', { taskId: retiredId, command: `printf replay > '${root}/effect'` })).phase).toBe('cleaned');
      await shell(`test ! -f '${root}/effect'`);
      running = true;
      await owner.control('start', { taskId: runningId, command: `while [ ! -f '${gate}' ]; do sleep 0.1; done; printf done` });
      expect((await owner.control('clean', { taskId: runningId })).phase).toBe('retained');
      await shell(`: > '${gate}'`);
      const result = await finished(owner, runningId);
      expect(result.phase).toBe('finished');
      expect(Buffer.from(result.stdout!, 'base64').toString()).toBe('done');
      expect((await owner.control('clean', { taskId: runningId })).phase).toBe('cleaned');
      running = false;
    } finally {
      if (running) { await shell(`: > '${gate}'`); await finished(owner, runningId); }
      if (owner.base.directory) await owner.control('stop');
      await shell(`rm -rf '${root}'`);
    }
  }, 20000);

  it('does not execute partial stdin and delivers complete input on retry', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      await owner.control('init');
      const command = 'cat';
      const input = 'memory-中\0-input\n\n';
      expect((await owner.control('start', { taskId, command, inputLength: Buffer.byteLength(input) }, 'short')).phase).toBe('input-needed');
      expect((await owner.control('query', { taskId })).phase).toBe('missing');
      await owner.control('start', { taskId, command, inputLength: Buffer.byteLength(input) }, input);
      const response = await finished(owner, taskId);
      expect(Buffer.from(response.stdout!, 'base64')).toEqual(Buffer.from(input));
    } finally {
      await shell(`rm -rf '${root}'`);
    }
  }, 20000);

  it.skipIf(!container)('retains interactive su shell state and a PTY while clearing collected output', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    try {
      await owner.control('init');
      const end = Date.now() + 10000;
      let state;
      do {
        state = await owner.control('su');
        if (Date.now() >= end) throw new Error('Native su instance did not become ready');
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (state.phase !== 'elevated');
      const first = `0000000001-${randomUUID()}`;
      await owner.control('start', { taskId: first, mode: 'su', command: 'cd /tmp; export SSH_MCP_TEST_VALUE=retained; test -t 0 && test -t 1 && printf terminal' });
      const result = await finished(owner, first);
      expect(result.phase).toBe('finished');
      expect(result.code).toBe(0);
      expect(Buffer.from(result.stdout!, 'base64').toString()).toBe('terminal');
      await owner.control('clean', { taskId: first });
      const second = `0000000002-${randomUUID()}`;
      await owner.control('start', { taskId: second, mode: 'su', command: 'printf "%s:%s" "$PWD" "$SSH_MCP_TEST_VALUE"' });
      const following = await finished(owner, second);
      expect(Buffer.from(following.stdout!, 'base64').toString()).toBe('/tmp:retained');
      await owner.control('clean', { taskId: second });
      expect((await shell(`wc -c < '${owner.base.directory}/terminal'`)).stdout.toString().trim()).toBe('0');
    } finally {
      await owner.control('stop');
      await shell(`sleep 1; rm -rf '${root}'`);
    }
  }, 30000);

  it('keeps live tasks across instances and reclaims only expired, dead instances', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const first = instance(root);
    const second = instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    second.base.cleanupAge = 1000;
    try {
      await first.control('init');
      await shell(`touch -d "@$(($(date +%s) - 2))" '${first.base.directory}/lease'`);
      await second.control('init');
      expect((await first.control('heartbeat')).phase).toBe('ready');
      await first.control('start', { taskId, command: `while [ ! -f '${root}/gate' ]; do sleep 0.1; done; printf alive` });
      const end = Date.now() + 10000;
      while ((await first.control('query', { taskId })).phase !== 'running') {
        if (Date.now() >= end) throw new Error('Native task did not enter running state');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await shell(`touch -t 202001010000 '${first.base.directory}/lease'`);
      await second.control('init');
      expect((await first.control('query', { taskId })).phase).toBe('running');
      await shell(`touch '${root}/gate'`);
      expect((await finished(first, taskId)).phase).toBe('finished');
      for (let attempt = 0; attempt < 20; attempt++) {
        await shell(`touch -t 202001010000 '${first.base.directory}/lease'`);
        await second.control('init');
        const remaining = (await shell(`if test -d '${first.base.directory}'; then printf exists; fi`)).stdout.toString();
        if (!remaining) break;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect((await first.control('query', { taskId })).phase).toBe('missing');
      expect((await second.control('heartbeat')).phase).toBe('ready');
    } finally {
      await shell(`touch '${root}/gate'; rm -rf '${root}'`);
    }
  }, 20000);

  it('does not dispatch an unclaimed task from an earlier boot', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      await owner.control('init');
      owner.base.generation = `previous-boot:${randomUUID()}`;
      await shell(`printf '%s' '${owner.base.generation}' > '${owner.base.directory}/generation'; mkdir '${owner.base.directory}/${taskId}'`);
      expect((await owner.control('heartbeat')).phase).toBe('unknown');
      expect((await owner.control('start', { taskId, command: `touch '${root}/effect'` })).phase).toBe('unknown');
      expect((await owner.control('query', { taskId })).phase).toBe('unknown');
      await shell(`test ! -e '${root}/effect'`);
    } finally {
      await shell(`rm -rf '${root}'`);
    }
  }, 20000);

  it('adapts an available scope launcher while preserving literal paths, environment, cwd and stdin', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(`${root}/tasks-$literal`, `cd '${root}'; PATH='${root}/bin':"$PATH" SSH_MCP_TEST_VALUE=kept `);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      // Substitute only the native manager boundary; execute the actual retained runner and business shell.
      await shell(`mkdir -p '${root}/bin'; cat > '${root}/bin/systemd-run' <<'STUB'
#!/bin/sh
case "$1" in --help) printf '%s\n' '--collect --expand-environment='; exit 0;; esac
while [ "$#" -gt 0 ]; do
  case "$1" in --system|--scope|--no-ask-password|--collect|--expand-environment=no) shift;; *) break;; esac
done
exec "$@"
STUB
chmod +x '${root}/bin/systemd-run'`);
      await owner.control('init');
      const input = 'scope-input\0\n';
      await owner.control('start', { taskId, command: 'printf "%s:%s:" "$PWD" "$SSH_MCP_TEST_VALUE"; cat', inputLength: Buffer.byteLength(input) }, input);
      const response = await finished(owner, taskId);
      expect(response.phase).toBe('finished');
      expect(response.code).toBe(0);
      expect(Buffer.from(response.stdout!, 'base64')).toEqual(Buffer.from(`${root}:kept:${input}`));
      await owner.control('clean', { taskId });
    } finally {
      await owner.control('stop');
      await shell(`rm -rf '${root}'`);
    }
  }, 20000);

  it('protects a live business process after its result monitor is killed', async () => {
    const root = `/tmp/ssh-mcp-${randomUUID()}`;
    const owner = instance(root);
    const collector = instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    const job = () => `${owner.base.directory}/${taskId}`;
    try {
      await owner.control('init');
      await owner.control('start', { taskId, command: `while [ ! -f '${root}/gate' ]; do sleep 0.1; done; printf done > '${root}/done'` });
      const end = Date.now() + 10000;
      while (!(await shell(`if test -f '${job()}/process'; then printf ready; fi`)).stdout.length) {
        if (Date.now() >= end) throw new Error('Business process identity was not published');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await shell(`read pid birth boot < '${job()}/claim'; kill -KILL "$pid"; touch -t 202001010000 '${owner.base.directory}/lease'`);
      await collector.control('init');
      expect((await owner.control('heartbeat')).phase).toBe('ready');
      expect((await owner.control('query', { taskId })).phase).toBe('unknown');
      await shell(`touch '${root}/gate'`);
      while (!(await shell(`if test -f '${root}/done'; then printf ready; fi`)).stdout.length) {
        if (Date.now() >= end) throw new Error('Business process did not finish after monitor loss');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect((await shell(`cat '${root}/done'`)).stdout.toString()).toBe('done');
    } finally {
      await shell(`touch '${root}/gate'; sleep 0.2; rm -rf '${root}'`);
    }
  }, 20000);
});
