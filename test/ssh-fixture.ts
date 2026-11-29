import { generateKeyPairSync } from 'crypto';
import { execFileSync, spawn } from 'child_process';
import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeSync } from 'fs';
import { readFile } from 'fs/promises';
import { join, posix } from 'path';
import type { Socket } from 'net';
import { Connection, Server, utils, type Attributes } from 'ssh2';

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

export interface SftpOperation {
  connection: number;
  op: 'open' | 'read' | 'write';
  path?: string;
  flags?: number;
  offset?: number;
}

/**
 * Serves SFTP from a local directory mapped to the remote root, with `home` as the login directory.
 * `intercept` runs before a request is answered: a promise delays the response and 'disconnect' drops the socket.
 */
export async function startSftpServer(options: {
  root: string;
  home?: string;
  intercept?: (operation: SftpOperation) => void | 'disconnect' | Promise<void>;
}) {
  const { STATUS_CODE } = utils.sftp;
  const home = options.home ?? '/home/test';
  const local = (path: string) => join(options.root, ...posix.resolve(home, path).split('/'));
  const descriptors = new Set<number>();
  let connections = 0;
  const server = await startSshServer(client => {
    const connection = ++connections;
    client.on('authentication', context => context.accept());
    client.on('ready', () => client.on('session', accept => accept().on('sftp', acceptSftp => {
      const sftp = acceptSftp();
      const handles = new Map<number, number>();
      let nextHandle = 0;
      const descriptor = (handle: Buffer) => {
        const fd = handles.get(handle.readUInt32BE(0));
        if (fd === undefined) throw Object.assign(new Error('Invalid handle'), { code: 'EBADF' });
        return fd;
      };
      const release = () => {
        for (const fd of handles.values()) { closeSync(fd); descriptors.delete(fd); }
        handles.clear();
      };
      sftp.once('end', release).once('close', release);
      const reply = async (reqId: number, operation: Omit<SftpOperation, 'connection'> | undefined, respond: () => void) => {
        try {
          if (operation && await options.intercept?.({ connection, ...operation }) === 'disconnect') {
            (client as Connection & { _sock: Socket })._sock.destroy();
            return;
          }
          respond();
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          sftp.status(reqId, code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : code === 'EACCES' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE, (error as Error).message);
        }
      };
      sftp.on('OPEN', (reqId, filename, flags, attrs) => void reply(reqId, { op: 'open', path: filename, flags }, () => {
        // ssh2 names only fopen-style combinations; a resumed write opens an existing file without truncation.
        const mode = utils.sftp.flagsToString(flags) ?? (flags & utils.sftp.OPEN_MODE.WRITE ? 'r+' : 'r');
        const fd = openSync(local(filename), mode, attrs.mode ?? 0o666);
        descriptors.add(fd);
        handles.set(++nextHandle, fd);
        const handle = Buffer.alloc(4);
        handle.writeUInt32BE(nextHandle);
        sftp.handle(reqId, handle);
      }));
      sftp.on('READ', (reqId, handle, offset, length) => void reply(reqId, { op: 'read', offset }, () => {
        const buffer = Buffer.alloc(length);
        const bytesRead = readSync(descriptor(handle), buffer, 0, length, offset);
        if (bytesRead) sftp.data(reqId, buffer.subarray(0, bytesRead));
        else sftp.status(reqId, STATUS_CODE.EOF);
      }));
      sftp.on('WRITE', (reqId, handle, offset, data) => void reply(reqId, { op: 'write', offset }, () => {
        writeSync(descriptor(handle), data, 0, data.length, offset);
        sftp.status(reqId, STATUS_CODE.OK);
      }));
      sftp.on('FSTAT', (reqId, handle) => void reply(reqId, undefined, () => {
        const stats = fstatSync(descriptor(handle));
        sftp.attrs(reqId, { mode: stats.mode, uid: 0, gid: 0, size: stats.size, atime: Math.floor(stats.atimeMs / 1000), mtime: Math.floor(stats.mtimeMs / 1000) });
      }));
      sftp.on('CLOSE', (reqId, handle) => void reply(reqId, undefined, () => {
        const fd = descriptor(handle);
        handles.delete(handle.readUInt32BE(0));
        descriptors.delete(fd);
        closeSync(fd);
        sftp.status(reqId, STATUS_CODE.OK);
      }));
      sftp.on('REMOVE', (reqId, path) => void reply(reqId, undefined, () => {
        unlinkSync(local(path));
        sftp.status(reqId, STATUS_CODE.OK);
      }));
      sftp.on('REALPATH', (reqId, path) => void reply(reqId, undefined, () => {
        sftp.name(reqId, [{ filename: posix.resolve(home, path), longname: '', attrs: {} as Attributes }]);
      }));
    })));
  });
  return {
    ...server,
    get connections() { return connections; },
    async close() {
      await server.close();
      // Windows keeps a temporary root busy while any served descriptor stays open.
      for (const fd of descriptors) closeSync(fd);
      descriptors.clear();
    },
  };
}

export function prepareLinuxSshFixture(container: string, username: string): void {
  // The caller explicitly selects a disposable container; no production SSH account is changed.
  execFileSync('docker', ['exec', '-e', `SSH_MCP_TEST_USER=${username}`, container, 'sh', '-c',
    'chmod u+s /bin/su; echo root:secret | chpasswd; printf "Defaults:%s lecture=never\\n" "$SSH_MCP_TEST_USER" > /etc/sudoers.d/ssh-mcp-test; chmod 0440 /etc/sudoers.d/ssh-mcp-test'], { windowsHide: true });
}
