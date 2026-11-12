import { generateKeyPairSync } from 'crypto';
import { execFileSync, spawn } from 'child_process';
import { readFile } from 'fs/promises';
import { join } from 'path';
import type { Socket } from 'net';
import { Connection, Server } from 'ssh2';

let privateKeyPem: string | Buffer | undefined;

export async function startSshServer(onConnection: (client: Connection) => void) {
  privateKeyPem ??= generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const clients = new Set<Connection>();
  const server = new Server({ hostKeys: [privateKeyPem] }, client => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    // These fixtures deliberately disconnect clients, including during teardown.
    client.on('error', () => {});
    onConnection(client);
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('SSH test server did not expose a TCP port'));
        return;
      }
      resolve(address.port);
    });
  });

  return {
    port,
    privateKeyPem,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      // decision: destroy fixture sockets at teardown; not wait for SSH end because Bun 1.3 retains a half-closed server peer after authentication rejection.
      // revisit when ssh2 exposes server-side connection destruction without its socket field.
      for (const client of clients) (client as Connection & { _sock: Socket })._sock.destroy();
    }),
  };
}

export async function waitForWindowsTaskProcesses(claims: Iterable<string>): Promise<void> {
  if (process.platform !== 'win32') return;
  const retained = [...claims];
  const alive = retained.some(text => {
    const claim = JSON.parse(text);
    return [claim.monitor, claim.child].some(identity => {
      if (!identity) return false;
      try { process.kill(identity.pid, 0); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
    });
  });
  if (!alive) return;
  // decision: wait on the claimed native process identities; not sleep after result publication because the detached monitor can still be releasing its cwd.
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$deadline = [DateTime]::UtcNow.AddSeconds(10)
foreach ($text in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
  $claim = $text | ConvertFrom-Json
  foreach ($identity in @($claim.monitor, $claim.child)) {
    if (-not $identity) { continue }
    try { $process = [Diagnostics.Process]::GetProcessById([int]$identity.pid) }
    catch [ArgumentException] { continue }
    try {
      if ($process.StartTime.ToUniversalTime().Ticks -ne [long]$identity.birth) { continue }
      $remaining = [Math]::Max(0, [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds)
      if (-not $process.WaitForExit($remaining)) { throw ('Test task process did not exit: ' + $identity.pid) }
    } catch [InvalidOperationException] { } finally { $process.Dispose() }
  }
}`;
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const errors: Buffer[] = [];
  child.stderr.on('data', data => errors.push(data));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(retained));
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(Buffer.concat(errors).toString() || `Task-process wait exited ${code}`)));
  });
}

export async function startShellServer(options: {
  home: string;
  onConnection?: () => void;
  disconnect?: (response: string) => boolean;
}) {
  const executions = new Set<Promise<void>>();
  const claims = new Map<string, string>();
  const claimErrors: unknown[] = [];
  async function waitForIdle() {
    await Promise.all(executions);
    if (claimErrors.length) throw claimErrors[0];
    await waitForWindowsTaskProcesses(claims.values());
    claims.clear();
  }
  const server = await startSshServer(client => {
    options.onConnection?.();
    client.on('authentication', context => context.accept());
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = process.platform === 'win32'
            ? spawn('cmd.exe', ['/s', '/c', info.command], { cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
            : spawn('sh', ['-c', info.command], { cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, HOME: options.home } });
          const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
          executions.add(closed);
          void closed.then(() => executions.delete(closed));
          let disconnected = false;
          child.stdout.on('data', (data: Buffer) => {
            if (disconnected) return;
            if (options.disconnect?.(data.toString())) {
              disconnected = true;
              client.end();
            } else if (!stream.destroyed) stream.write(data);
          });
          child.stderr.on('data', (data: Buffer) => { if (!stream.destroyed) stream.stderr.write(data); });
          const input: Buffer[] = [];
          stream.on('data', data => {
            if (process.platform === 'win32') input.push(Buffer.from(data));
            if (!child.stdin.destroyed) child.stdin.write(data);
          });
          let endingInput = false;
          const endInput = () => {
            if (endingInput) return;
            endingInput = true;
            const rememberClaim = async () => {
              if (process.platform !== 'win32') return;
              let envelope;
              try { envelope = JSON.parse(Buffer.concat(input).toString()); } catch { return; }
              const request = envelope.request;
              if (!request?.directory || !request.taskId) return;
              const path = join(request.directory, request.taskId, 'claim.json');
              try { claims.set(path, await readFile(path, 'utf8')); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            };
            // Read the identity before EOF lets a clean controller remove its claim file.
            void rememberClaim().catch(error => claimErrors.push(error)).finally(() => child.stdin.end());
          };
          stream.on('end', endInput);
          stream.on('close', () => { endInput(); child.kill(); });
          child.stdin.on('error', () => {});
          child.on('error', error => {
            if (!stream.destroyed) { stream.stderr.write(error.message); stream.exit(127); stream.end(); }
          });
          child.on('close', code => {
            if (!stream.destroyed && !disconnected) { stream.exit(code ?? 255); stream.end(); }
          });
        });
      });
    });
  });
  return {
    ...server,
    waitForIdle,
    async close() {
      // decision: await execution-process closure; not socket closure alone because Windows shells can still hold the temporary cwd.
      await server.close();
      await waitForIdle();
    },
  };
}

export function prepareLinuxSshFixture(container: string, username: string): void {
  // The caller explicitly selects a disposable container; no production SSH account is changed.
  execFileSync('docker', ['exec', '-e', `SSH_MCP_TEST_USER=${username}`, container, 'sh', '-c',
    'chmod u+s /bin/su; echo root:secret | chpasswd; printf "Defaults:%s lecture=never\\n" "$SSH_MCP_TEST_USER" > /etc/sudoers.d/ssh-mcp-test; chmod 0440 /etc/sudoers.d/ssh-mcp-test'], { windowsHide: true });
}
