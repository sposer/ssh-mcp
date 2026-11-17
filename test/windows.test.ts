import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdir, readFile, readdir, rm, writeFile, utimes } from 'fs/promises';
import { join } from 'path';
import { describe, expect, it } from 'bun:test';
import { setTimeout as delay } from 'timers/promises';
import { windowsControl } from '../src/windows';
import { parseControlResponse, type ControlRequest, type ControlResponse } from '../src/protocol';
import { nativeTests } from './setup';
import { waitForWindowsTaskProcesses } from './ssh-fixture';

async function control(request: ControlRequest, input: string | Buffer = '', environment?: NodeJS.ProcessEnv): Promise<ControlResponse> {
  const invocation = windowsControl(request, input);
  // Exercise cmd, the OpenSSH default, rather than bypass its command-line boundary.
  const child = spawn('cmd.exe', ['/s', '/c', invocation.command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: environment });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', data => stdout.push(data));
  child.stderr.on('data', data => stderr.push(data));
  child.stdin.on('error', () => {});
  child.stdin.end(invocation.stdin);
  await new Promise<void>((resolve, reject) => { child.on('error', reject); child.on('close', () => resolve()); });
  const response = parseControlResponse(Buffer.concat(stdout));
  if (response.phase === 'error') throw new Error(`${response.message}: ${Buffer.concat(stderr).toString()}`);
  return response;
}

async function instance(root: string | undefined, age = 3600000, environment?: NodeJS.ProcessEnv) {
  const request: ControlRequest = { action: 'init', instanceId: randomUUID(), stateDir: root, cleanupAge: age };
  const response = await control(request, '', environment);
  request.directory = Buffer.from(response.directory!, 'base64').toString();
  request.generation = response.generation;
  return {
    request,
    async invoke(action: ControlRequest['action'], fields: Partial<ControlRequest> = {}, input: string | Buffer = '') {
      if (action === 'stop') {
        const entries = await readdir(request.directory!, { withFileTypes: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw error;
        });
        const claims: string[] = [];
        for (const entry of entries.filter(entry => entry.isDirectory())) {
          const claim = await readFile(join(request.directory!, entry.name, 'claim.json'), 'utf8').catch(error => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
          });
          if (claim) claims.push(claim);
        }
        await waitForWindowsTaskProcesses(claims);
      }
      return control({ ...request, ...fields, action }, input, environment);
    },
  };
}

function powershell(script: string): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}
function literal(value: string): string { return `'${value.replace(/'/g, "''")}'`; }
async function collect(owner: Awaited<ReturnType<typeof instance>>, taskId: string) {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let out = 0; let err = 0;
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const response = await owner.invoke('query', { taskId, stdoutOffset: out, stderrOffset: err });
    const nextOut = Buffer.from(response.stdout ?? '', 'base64');
    const nextErr = Buffer.from(response.stderr ?? '', 'base64');
    stdout.push(nextOut); stderr.push(nextErr); out += nextOut.length; err += nextErr.length;
    if (response.phase === 'finished' && out >= response.stdoutSize! && err >= response.stderrSize!) {
      const claim = await readFile(join(owner.request.directory!, taskId, 'claim.json'), 'utf8');
      await waitForWindowsTaskProcesses([claim]);
      return { code: response.code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
    }
    if (response.phase === 'unknown' || response.phase === 'missing') {
      const diagnostic = await readFile(join(owner.request.directory!, taskId, 'error'), 'utf8').catch(() => '');
      throw new Error(`Task entered ${response.phase}: ${diagnostic}`);
    }
    await delay(100);
  }
  throw new Error('Windows task did not finish');
}

describe('Windows task controller', () => {
  it.skipIf(!nativeTests || process.platform !== 'win32')('resolves default and configured task roots against the remote home', async () => {
    const home = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const environment = { ...process.env, USERPROFILE: home };
    await mkdir(home, { recursive: true });
    try {
      for (const [stateDir, expectedRoot] of [
        [undefined, join(home, '.local', 'ssh-mcp', 'tasks')],
        ['~/custom/tasks', join(home, 'custom', 'tasks')],
      ] as const) {
        const owner = await instance(stateDir, 3600000, environment);
        try {
          expect(owner.request.directory).toBe(join(expectedRoot, owner.request.instanceId));
        } finally {
          await owner.invoke('stop');
        }
      }
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30000);

  it('keeps control argv below the cmd limit even for a long Unicode request', () => {
    const request: ControlRequest = { action: 'start', instanceId: randomUUID(), directory: 'C:\\tasks', generation: randomUUID(), command: '中'.repeat(10000), cleanupAge: 3600000 };
    expect(windowsControl(request).command.length).toBeLessThan(8191);
  });

  it.skipIf(!nativeTests || process.platform !== 'win32')('runs the detached CIM monitor and its business shell without consoles', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const owner = await instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      const command = powershell(`
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class NativeConsole { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid); }'
$businessConsole = [NativeConsole]::GetConsoleWindow().ToInt64()
$claim = Get-Content -LiteralPath ${literal(join(owner.request.directory!, taskId, 'claim.json'))} -Raw | ConvertFrom-Json
[void][NativeConsole]::FreeConsole()
$attached = [NativeConsole]::AttachConsole([uint32]$claim.monitor.pid)
$attachError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
if (-not $attached -and $attachError -ne 6) { throw ('AttachConsole failed: ' + $attachError) }
$monitorConsole = [NativeConsole]::GetConsoleWindow().ToInt64()
if ($attached) { [void][NativeConsole]::FreeConsole() }
[IO.File]::WriteAllText(${literal(join(root, 'console.json'))}, (ConvertTo-Json -Compress @{ businessConsole = $businessConsole; monitorConsole = $monitorConsole }))
`);
      await owner.invoke('start', { taskId, command, mode: 'exec', inputLength: 0 });
      const result = await collect(owner, taskId);
      expect(result.code).toBe(0);
      expect(result.stderr).toEqual(Buffer.alloc(0));
      // Inspect only this task's console handles; a hidden console window still has a nonzero handle.
      expect(JSON.parse(await readFile(join(root, 'console.json'), 'utf8'))).toEqual({ businessConsole: 0, monitorConsole: 0 });
      await owner.invoke('clean', { taskId });
    } finally {
      await owner.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30000);

  it.skipIf(!nativeTests || process.platform !== 'win32')('claims once, preserves bytes and exit status, rejects partial input, and cleans without allowing replay', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const tasks = join(root, 'tasks');
    await mkdir(root, { recursive: true });
    let owner: Awaited<ReturnType<typeof instance>> | undefined;
    try {
      owner = await instance(tasks);
      const counter = join(root, 'counter');
      const expected = '中'.repeat(24000);
      const taskId = `0000000001-${randomUUID()}`;
      // Keep the business command within the actual cmd language's limit; output itself is unbounded.
      const fixture = join(root, 'output');
      await writeFile(fixture, expected);
      const actualCommand = powershell(`[IO.File]::AppendAllText(${literal(counter)}, 'x'); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Out.Write([IO.File]::ReadAllText(${literal(fixture)})); [Console]::Error.Write('problem'); exit 7`);
      await Promise.all([owner.invoke('start', { taskId, command: actualCommand, mode: 'exec', inputLength: 0 }), owner.invoke('start', { taskId, command: actualCommand, mode: 'exec', inputLength: 0 })]);
      const result = await collect(owner, taskId);
      expect(result).toEqual({ code: 7, stdout: Buffer.from(expected), stderr: Buffer.from('problem') });
      expect(await readFile(counter, 'utf8')).toBe('x');
      await owner.invoke('clean', { taskId });
      expect((await owner.invoke('start', { taskId, command: actualCommand, mode: 'exec', inputLength: 0 })).phase).toBe('cleaned');
      await expect(readFile(join(owner.request.directory!, taskId, 'request.json'))).rejects.toThrow();
      expect(await readFile(counter, 'utf8')).toBe('x');
      const inputId = `0000000002-${randomUUID()}`;
      const input = Buffer.from('memory-中-input\n');
      const inputCommand = powershell('[Console]::OpenStandardInput().CopyTo([Console]::OpenStandardOutput())');
      expect((await owner.invoke('start', { taskId: inputId, command: inputCommand, mode: 'exec', inputLength: input.length }, 'partial')).phase).toBe('input-needed');
      expect((await owner.invoke('query', { taskId: inputId })).phase).toBe('missing');
      await owner.invoke('start', { taskId: inputId, command: inputCommand, mode: 'exec', inputLength: input.length }, input);
      expect((await collect(owner, inputId)).stdout).toEqual(input);
      await owner.invoke('clean', { taskId: inputId });
    } finally {
      await owner?.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 90000);

  it.skipIf(!nativeTests || process.platform !== 'win32')('retires missing tasks against late starts while retaining unfinished commands', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const owner = await instance(root);
    const retiredId = `0000000001-${randomUUID()}`;
    const runningId = `0000000002-${randomUUID()}`;
    const gate = join(root, 'gate');
    const effect = join(root, 'effect');
    let running = false;
    try {
      expect((await owner.invoke('clean', { taskId: retiredId })).phase).toBe('cleaned');
      expect((await owner.invoke('start', { taskId: retiredId, command: powershell(`[IO.File]::WriteAllText(${literal(effect)}, 'replay')`), inputLength: 0 })).phase).toBe('cleaned');
      await expect(readFile(effect)).rejects.toThrow();
      running = true;
      await owner.invoke('start', { taskId: runningId, command: powershell(`$ProgressPreference='SilentlyContinue'; while (-not [IO.File]::Exists(${literal(gate)})) { Start-Sleep -Milliseconds 100 }; [Console]::Out.Write('done')`), inputLength: 0 });
      expect((await owner.invoke('clean', { taskId: runningId })).phase).toBe('retained');
      await writeFile(gate, '');
      expect(await collect(owner, runningId)).toEqual({ stdout: Buffer.from('done'), stderr: Buffer.alloc(0), code: 0 });
      expect((await owner.invoke('clean', { taskId: runningId })).phase).toBe('cleaned');
      running = false;
    } finally {
      if (running) { await writeFile(gate, ''); await collect(owner, runningId); }
      await owner.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30000);

  it.skipIf(!nativeTests || process.platform !== 'win32')('does not dispatch an unclaimed task from an earlier boot', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const owner = await instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    const effect = join(root, 'effect');
    try {
      const path = join(owner.request.directory!, 'instance.json');
      const metadata = JSON.parse(await readFile(path, 'utf8'));
      metadata.boot = 'previous-boot';
      await writeFile(path, JSON.stringify(metadata));
      await mkdir(join(owner.request.directory!, taskId));
      expect((await owner.invoke('heartbeat')).phase).toBe('unknown');
      expect((await owner.invoke('start', { taskId, command: powershell(`[IO.File]::WriteAllText(${literal(effect)}, 'effect')`), inputLength: 0 })).phase).toBe('unknown');
      expect((await owner.invoke('query', { taskId })).phase).toBe('unknown');
      await expect(readFile(effect)).rejects.toThrow();
    } finally {
      await owner.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30000);

  it.skipIf(!nativeTests || process.platform !== 'win32')('collects the actual result when the business command closes stdin early', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    const owner = await instance(root);
    const taskId = `0000000001-${randomUUID()}`;
    try {
      const command = powershell('[Console]::OpenStandardInput().Close(); [Console]::Out.Write("completed"); exit 7');
      const input = Buffer.alloc(8192, 120);
      await owner.invoke('start', { taskId, command, mode: 'exec', inputLength: input.length }, input);
      expect(await collect(owner, taskId)).toEqual({ stdout: Buffer.from('completed'), stderr: Buffer.alloc(0), code: 7 });
      await owner.invoke('clean', { taskId });
    } finally {
      await owner.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30000);

  it.skipIf(!nativeTests || process.platform !== 'win32')('honors each instance retention lease and protects a live child when its monitor dies', async () => {
    const root = join(process.cwd(), '.ohmo', `test-windows-${randomUUID()}`);
    await mkdir(root, { recursive: true });
    const tasks = join(root, 'tasks');
    const owner = await instance(tasks, 3600000);
    let collector: Awaited<ReturnType<typeof instance>> | undefined;
    const taskId = `0000000001-${randomUUID()}`;
    const marker = join(root, 'done');
    const gate = join(root, 'release');
    try {
      const recent = new Date(Date.now() - 2000);
      await utimes(join(owner.request.directory!, 'lease'), recent, recent);
      collector = await instance(tasks, 1000);
      expect((await owner.invoke('heartbeat')).phase).toBe('ready');
      await owner.invoke('start', { taskId, mode: 'exec', inputLength: 0, command: powershell(`while (-not [IO.File]::Exists(${literal(gate)})) { Start-Sleep -Milliseconds 50 }; [IO.File]::WriteAllText(${literal(marker)}, 'done')`) });
      const claimPath = join(owner.request.directory!, taskId, 'claim.json');
      let claim: any;
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        try { claim = JSON.parse(await readFile(claimPath, 'utf8')); if (claim.child) break; } catch { }
        await delay(100);
      }
      if (!claim?.child) throw new Error('Business process identity was not published');
      const stop = spawn('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${claim.monitor.pid} -Force`], { windowsHide: true });
      await new Promise<void>(resolve => stop.once('close', () => resolve()));
      await utimes(join(owner.request.directory!, 'lease'), new Date(0), new Date(0));
      await collector.invoke('init');
      expect((await owner.invoke('query', { taskId })).phase).toBe('running');
      await writeFile(gate, '');
      const completed = Date.now() + 15000;
      while ((await owner.invoke('query', { taskId })).phase !== 'unknown') {
        if (Date.now() >= completed) throw new Error('Business process did not exit after monitor loss');
        await delay(50);
      }
      expect(await readFile(marker, 'utf8')).toBe('done');
      await utimes(join(owner.request.directory!, 'lease'), new Date(0), new Date(0));
      await collector.invoke('init');
      expect((await owner.invoke('heartbeat')).phase).toBe('missing');
      expect((await collector.invoke('heartbeat')).phase).toBe('ready');
    } finally {
      await writeFile(gate, '');
      await owner.invoke('stop');
      await collector?.invoke('stop');
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 90000);
});
