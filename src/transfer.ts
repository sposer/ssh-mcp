import { open, type FileHandle } from 'fs/promises';
import { setTimeout as delay } from 'timers/promises';
import { utils, type SFTPWrapper, type Stats } from 'ssh2';
import { SSHConnectionManager, SSHTransportError, isRecoverable } from './connection';
import { quoteShell } from './protocol';

const CHUNK_SIZE = 32 * 1024;
const CONCURRENCY = 64;
const { OPEN_MODE } = utils.sftp;
// ssh2 1.17 silently drops requests written after channel close, so their callbacks would never run.
const closedChannels = new WeakSet<SFTPWrapper>();

export interface TransferProgress {
  transferred: number;
  size?: number;
}

export interface ElevatedCommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface Elevation {
  staging: string;
  run(command: string): Promise<ElevatedCommandResult>;
}

function request<T>(sftp: SFTPWrapper, operation: (callback: (error: Error | null | undefined, value: T) => void) => void): Promise<T> {
  if (closedChannels.has(sftp)) return Promise.reject(new SSHTransportError('SFTP channel closed'));
  return new Promise<T>((resolve, reject) => operation((error, value) => error ? reject(error) : resolve(value)));
}

function openRemote(sftp: SFTPWrapper, path: string, flags: number, mode?: number): Promise<Buffer> {
  return request<Buffer>(sftp, callback => sftp.open(sftpPath(path), flags, mode === undefined ? {} : { mode }, callback)).catch(error => {
    // SFTP status text carries no path; transport errors stay unchanged for reconnect classification.
    if (isRecoverable(error)) throw error;
    throw Object.assign(new Error(`Cannot open remote file ${path}: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
  });
}

/** Maps the SSH account home shorthand onto SFTP's login directory. */
export function sftpPath(path: string): string {
  if (path === '~') return '.';
  return path.startsWith('~/') ? path.slice(2) || '.' : path;
}

async function connected<T>(manager: SSHConnectionManager, signal: AbortSignal, operation: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  let backoff = 250;
  for (;;) {
    signal.throwIfAborted();
    let sftp: SFTPWrapper | undefined;
    const onAbort = () => { try { sftp?.end(); } catch { /* channel may already be closed */ } };
    try {
      await manager.ensureConnected(signal);
      const channel = sftp = await manager.sftp(signal);
      const onClose = () => closedChannels.add(channel);
      channel.once('end', onClose).once('close', onClose);
      signal.addEventListener('abort', onAbort, { once: true });
      return await operation(sftp);
    } catch (error) {
      signal.throwIfAborted();
      if (!isRecoverable(error)) throw error;
      await delay(backoff, undefined, { signal });
      backoff = Math.min(backoff * 2, 5000);
    } finally {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  }
}

/**
 * Copies fixed-size ranges with bounded parallelism and records the contiguous confirmed prefix.
 * `copy` returns fewer bytes than requested only at the end of the source.
 */
async function copyRanges(
  progress: TransferProgress,
  limit: number,
  copy: (offset: number, length: number) => Promise<number>,
  signal: AbortSignal,
): Promise<number> {
  const pending: { offset: number; done: boolean }[] = [];
  let next = progress.transferred;
  let end = limit;
  let failure: { error: unknown } | undefined;
  const confirm = () => {
    while (pending.length && pending[0].done) pending.shift();
    // Ranges past a discovered end are not content and never advance the resumable offset.
    progress.transferred = Math.min(pending.length ? pending[0].offset : next, end);
  };
  const worker = async () => {
    while (!failure && !signal.aborted && next < end) {
      const range = { offset: next, done: false };
      const length = Math.min(CHUNK_SIZE, end - next);
      next += length;
      pending.push(range);
      try {
        const copied = await copy(range.offset, length);
        if (copied < length) end = Math.min(end, range.offset + copied);
        range.done = true;
      } catch (error) {
        failure ??= { error };
      }
      confirm();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  signal.throwIfAborted();
  if (failure) throw failure.error;
  return end;
}

async function closeRemote(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  await request<void>(sftp, callback => sftp.close(handle, error => callback(error, undefined)));
}

async function writeRemote(sftp: SFTPWrapper, handle: Buffer, buffer: Buffer, position: number): Promise<void> {
  await request<void>(sftp, callback => sftp.write(handle, buffer, 0, buffer.length, position, error => callback(error, undefined)));
}

async function readRemote(sftp: SFTPWrapper, handle: Buffer, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
  return request<number>(sftp, callback => sftp.read(handle, buffer, offset, length, position, (error, bytesRead) => callback(error, bytesRead)));
}

/** Streams a local file into the remote path; resumed attempts continue at the confirmed offset. */
export async function upload(
  manager: SSHConnectionManager,
  localPath: string,
  remotePath: string,
  progress: TransferProgress,
  signal: AbortSignal,
  mode?: number,
): Promise<number> {
  const local = await open(localPath, 'r');
  try {
    const stats = await local.stat();
    if (!stats.isFile()) throw new Error(`Local path is not a file: ${localPath}`);
    progress.size = stats.size;
    return await connected(manager, signal, async sftp => {
      // decision: write the destination in place like sftp put; not rename a temporary file because replacement drops the existing file's owner, mode, links and symlink target.
      const flags = progress.transferred === 0 ? OPEN_MODE.WRITE | OPEN_MODE.CREAT | OPEN_MODE.TRUNC : OPEN_MODE.WRITE;
      const handle = await openRemote(sftp, remotePath, flags, mode);
      try {
        await copyRanges(progress, stats.size, async (offset, length) => {
          // ssh2 keeps the source buffer until an oversized write is fully acknowledged.
          const buffer = Buffer.allocUnsafe(length);
          for (let filled = 0; filled < length;) {
            const { bytesRead } = await local.read(buffer, filled, length - filled, offset + filled);
            if (!bytesRead) throw new Error(`Local file changed during upload: ${localPath}`);
            filled += bytesRead;
          }
          await writeRemote(sftp, handle, buffer, offset);
          return length;
        }, signal);
      } catch (error) {
        await closeRemote(sftp, handle).catch(() => {});
        throw error;
      }
      await closeRemote(sftp, handle);
      return stats.size;
    });
  } finally {
    await local.close();
  }
}

/** Streams a remote file into the local path; the local file is replaced only after the source opens. */
export async function download(
  manager: SSHConnectionManager,
  remotePath: string,
  localPath: string,
  progress: TransferProgress,
  signal: AbortSignal,
): Promise<number> {
  let local: FileHandle | undefined;
  try {
    return await connected(manager, signal, async sftp => {
      const handle = await openRemote(sftp, remotePath, OPEN_MODE.READ);
      try {
        if (!local) {
          const stats = await request<Stats>(sftp, callback => sftp.fstat(handle, callback));
          if (typeof stats.mode === 'number' && stats.isDirectory()) throw new Error(`Remote path is a directory: ${remotePath}`);
          if (typeof stats.size === 'number') progress.size = stats.size;
          local = await open(localPath, 'w');
        }
        const file = local;
        // decision: read until EOF and report the stat size only as progress; not stop at the stat size because procfs and growing files report sizes that differ from their content.
        const end = await copyRanges(progress, Infinity, async (offset, length) => {
          const buffer = Buffer.allocUnsafe(length);
          let filled = 0;
          while (filled < length) {
            const bytesRead = await readRemote(sftp, handle, buffer, filled, length - filled, offset + filled);
            if (!bytesRead) break;
            filled += bytesRead;
          }
          if (filled) await file.write(buffer, 0, filled, offset);
          return filled;
        }, signal);
        // Reads already in flight past EOF can land bytes appended by a concurrent writer.
        await file.truncate(end);
        return end;
      } finally {
        await closeRemote(sftp, handle).catch(() => {});
      }
    });
  } finally {
    await local?.close();
  }
}

async function remove(manager: SSHConnectionManager, path: string, signal: AbortSignal): Promise<void> {
  await connected(manager, signal, sftp => request<void>(sftp, callback => sftp.unlink(path, error => callback(error, undefined))));
}

async function createPrivate(manager: SSHConnectionManager, path: string, signal: AbortSignal): Promise<void> {
  await connected(manager, signal, async sftp => {
    await closeRemote(sftp, await openRemote(sftp, path, OPEN_MODE.WRITE | OPEN_MODE.CREAT | OPEN_MODE.TRUNC, 0o600));
  });
}

/** Resolves relative and ~/ paths against the SSH account home for commands run by another account. */
async function accountPath(manager: SSHConnectionManager, path: string, signal: AbortSignal): Promise<string> {
  if (path.startsWith('/')) return path;
  const home = await connected(manager, signal, sftp => request<string>(sftp, callback => sftp.realpath('.', callback)));
  const relative = sftpPath(path);
  return relative === '.' ? home : `${home.replace(/\/+$/, '')}/${relative}`;
}

async function elevate(elevation: Elevation, script: string, source: string, destination: string): Promise<void> {
  const result = await elevation.run(`sh -c ${quoteShell(script)} sh ${quoteShell(source)} ${quoteShell(destination)}`);
  // A persistent su PTY reports diagnostics on stdout; keep both streams unchanged.
  if (result.code !== 0) throw new Error([`Elevated copy failed with exit code ${result.code}`, result.stdout, result.stderr].filter(Boolean).join('\n'));
}

// decision: stage elevated transfers in the private instance directory and copy content as root; not run SFTP as root because sudo and su elevate commands, not the SFTP subsystem.
// Content is written through the destination like a shell redirection, so an existing root file keeps its owner and mode.

export async function elevatedUpload(
  manager: SSHConnectionManager,
  localPath: string,
  remotePath: string,
  elevation: Elevation,
  progress: TransferProgress,
  signal: AbortSignal,
): Promise<{ bytes: number; path: string }> {
  const target = await accountPath(manager, remotePath, signal);
  try {
    const bytes = await upload(manager, localPath, elevation.staging, progress, signal, 0o600);
    await elevate(elevation, 'cat -- "$1" >| "$2"; status=$?; rm -f -- "$1"; exit "$status"', elevation.staging, target);
    return { bytes, path: target };
  } catch (error) {
    if (!signal.aborted) await remove(manager, elevation.staging, signal).catch(() => {});
    throw error;
  }
}

export async function elevatedDownload(
  manager: SSHConnectionManager,
  remotePath: string,
  localPath: string,
  elevation: Elevation,
  progress: TransferProgress,
  signal: AbortSignal,
): Promise<{ bytes: number; path: string }> {
  const source = await accountPath(manager, remotePath, signal);
  try {
    // The SSH account owns the private staging file, so root writes content without changing its owner or mode.
    await createPrivate(manager, elevation.staging, signal);
    await elevate(elevation, 'cat -- "$1" >| "$2"', source, elevation.staging);
    return { bytes: await download(manager, elevation.staging, localPath, progress, signal), path: localPath };
  } finally {
    if (!signal.aborted) await remove(manager, elevation.staging, signal).catch(() => {});
  }
}
