import { afterEach, describe, expect, it } from 'bun:test';
import { utils, type Connection } from 'ssh2';
import { isRecoverable, SSHConnectionManager, SSHTransportError } from '../src/connection';
import { startSshServer } from './ssh-fixture';

function authenticatedClient(
  client: Connection,
  onExec: (accept: any, reject: any, command: string, client: Connection) => void,
  onPty?: () => void,
): void {
  client.on('authentication', context => context.accept());
  client.on('ready', () => {
    client.on('session', accept => {
      const session = accept();
      session.on('pty', acceptPty => {
        onPty?.();
        acceptPty();
      });
      session.on('exec', (acceptExec, rejectExec, info) => {
        onExec(acceptExec, rejectExec, info.command, client);
      });
    });
  });
}

async function rejected(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error('Expected promise to reject');
}

function managerFor(port: number): SSHConnectionManager {
  return new SSHConnectionManager({ host: '127.0.0.1', port, username: 'test', password: 'test' });
}

describe('SSHConnectionManager control transport', () => {
  let manager: SSHConnectionManager | undefined;
  let closeServer: (() => Promise<void>) | undefined;

  afterEach(async () => {
    manager?.close();
    manager = undefined;
    await closeServer?.();
    closeServer = undefined;
  });

  it('retries repeated transport loss through one shared connection recovery', async () => {
    let opened = 0;
    const server = await startSshServer(client => {
      opened += 1;
      if (opened < 4) {
        client.on('authentication', () => client.end());
        return;
      }
      authenticatedClient(client, acceptExec => {
        const stream = acceptExec();
        stream.exit(0);
        stream.end();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);

    await Promise.all([manager.connect(), manager.ensureConnected(), manager.connect()]);

    expect(manager.isConnected()).toBe(true);
    expect(opened).toBe(4);
  }, 15000);

  it('does not retry an authentication failure', async () => {
    let opened = 0;
    const server = await startSshServer(client => {
      opened += 1;
      client.on('authentication', context => context.reject());
    });
    closeServer = server.close;
    manager = managerFor(server.port);

    const error = await rejected(manager.connect());

    expect(isRecoverable(error)).toBe(false);
    expect(opened).toBe(1);
  }, 10000);

  it('authenticates with an encrypted private key and fails without retrying on missing or wrong passphrase', async () => {
    const passphrase = 'synthetic-key-passphrase';
    const keyPair = utils.generateKeyPairSync('ed25519', {
      passphrase,
      cipher: 'aes256-ctr',
      rounds: 16,
    });
    const parsedPublicKey = utils.parseKey(keyPair.public);
    if (parsedPublicKey instanceof Error) throw parsedPublicKey;
    const allowedPublicKey = Array.isArray(parsedPublicKey) ? parsedPublicKey[0] : parsedPublicKey;

    let opened = 0;
    const server = await startSshServer(client => {
      opened += 1;
      client.on('authentication', context => {
        if (
          context.method === 'publickey'
          && context.key.algo === allowedPublicKey.type
          && context.key.data.equals(allowedPublicKey.getPublicSSH())
          && (!context.signature || allowedPublicKey.verify(context.blob, context.signature, context.hashAlgo) === true)
        ) {
          context.accept();
          return;
        }
        context.reject(['publickey']);
      });
      client.on('ready', () => {
        client.on('session', accept => {
          const session = accept();
          session.on('exec', acceptExec => {
            const stream = acceptExec();
            stream.write('key-auth-ok');
            stream.exit(0);
            stream.end();
          });
        });
      });
    });
    closeServer = server.close;

    manager = new SSHConnectionManager({
      host: '127.0.0.1',
      port: server.port,
      username: 'test',
      privateKey: keyPair.private,
      passphrase,
    });
    await manager.connect();
    expect(manager.isConnected()).toBe(true);
    expect((await manager.run({ command: 'check' })).stdout.toString()).toBe('key-auth-ok');
    expect(opened).toBe(1);
    manager.close();

    for (const badPassphrase of [undefined, 'wrong-passphrase']) {
      manager = new SSHConnectionManager({
        host: '127.0.0.1',
        port: server.port,
        username: 'test',
        privateKey: keyPair.private,
        passphrase: badPassphrase,
      });
      const error = await rejected(manager.connect());
      expect(isRecoverable(error)).toBe(false);
      manager.close();
    }
    expect(opened).toBe(1);
  }, 10000);

  it('cancels one connection waiter without canceling the shared connection', async () => {
    let opened = 0;
    const server = await startSshServer(client => {
      opened += 1;
      client.on('authentication', context => {
        setTimeout(() => context.accept(), 100);
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    const controller = new AbortController();

    const canceled = manager.connect(controller.signal);
    const survivor = manager.ensureConnected();
    setTimeout(() => controller.abort(), 10);

    const error = await rejected(canceled);
    await survivor;

    expect(error.name).toBe('AbortError');
    expect(opened).toBe(1);
    expect(manager.isConnected()).toBe(true);
  }, 10000);

  it('close cancels shared connection waiters and keeps them bound to the old lifecycle', async () => {
    let opened = 0;
    let firstAuthentication!: () => void;
    const authenticationStarted = new Promise<void>(resolve => {
      firstAuthentication = resolve;
    });
    const server = await startSshServer(client => {
      opened += 1;
      client.on('authentication', context => {
        if (opened === 1) {
          firstAuthentication();
          setTimeout(() => context.accept(), 150);
        } else {
          context.accept();
        }
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    const oldSignal = manager.signal;
    const oldWaiter = manager.connect();
    await authenticationStarted;

    manager.close();
    const error = await rejected(oldWaiter);
    await manager.connect();

    expect(error.name).toBe('AbortError');
    expect(oldSignal.aborted).toBe(true);
    expect(manager.signal).not.toBe(oldSignal);
    expect(opened).toBe(2);
    expect(manager.isConnected()).toBe(true);
  }, 10000);

  it('starts a new lifecycle after close without allowing an old event to clear its connection', async () => {
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        const stream = acceptExec();
        stream.exit(0);
        stream.end();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();

    const oldConnection = manager.getConnection();
    const oldSignal = manager.signal;
    const destroyOldConnection = oldConnection.destroy.bind(oldConnection);
    let releaseOldDestroy: (() => void) | undefined;
    oldConnection.destroy = () => {
      releaseOldDestroy = () => destroyOldConnection();
      return oldConnection;
    };

    manager.close();
    expect(oldSignal.aborted).toBe(true);
    await manager.connect();
    const newConnection = manager.getConnection();
    releaseOldDestroy?.();
    oldConnection.emit('close');

    expect(manager.signal).not.toBe(oldSignal);
    expect(manager.getConnection()).toBe(newConnection);
    expect(manager.isConnected()).toBe(true);
  }, 10000);

  it('cancels an active run when the manager lifecycle closes', async () => {
    let commandStarted!: () => void;
    const started = new Promise<void>(resolve => {
      commandStarted = resolve;
    });
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        acceptExec();
        commandStarted();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();
    const lifecycleSignal = manager.signal;

    const command = manager.run({ command: 'wait-for-cancel' });
    await started;
    manager.close();
    const error = await rejected(command);

    expect(lifecycleSignal.aborted).toBe(true);
    expect(error.name).toBe('AbortError');
  }, 10000);

  it('cancels one run with its AbortSignal while keeping the shared connection usable', async () => {
    let commandStarted!: () => void;
    const started = new Promise<void>(resolve => {
      commandStarted = resolve;
    });
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        acceptExec();
        commandStarted();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();
    const controller = new AbortController();

    const command = manager.run({ command: 'wait-for-cancel' }, controller.signal);
    await started;
    controller.abort();
    const error = await rejected(command);

    expect(error.name).toBe('AbortError');
    expect(manager.isConnected()).toBe(true);
  }, 10000);

  it('answers a PTY password prompt before sending command input and omits bootstrap output from transport errors', async () => {
    const password = 'synthetic-secret-value';
    let ptyRequests = 0;
    let inputBeforePrompt = '';
    let receivedInput = '';
    const server = await startSshServer(client => {
      authenticatedClient(client, (acceptExec, _rejectExec, command, connection) => {
        const stream = acceptExec();
        if (command === 'fail-after-password') {
          stream.on('data', () => connection.end());
          stream.write('Password: ');
          return;
        }

        let promptSent = false;
        stream.on('data', (data: Buffer) => {
          const input = data.toString();
          if (!promptSent) inputBeforePrompt += input;
          else receivedInput += input;
          if (receivedInput.includes(password)) {
            stream.write('authenticated');
            stream.exit(0);
            stream.end();
          }
        });
        setTimeout(() => {
          promptSent = true;
          stream.write('Password: ');
        }, 20);
      }, () => {
        ptyRequests += 1;
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();

    const result = await manager.run({ command: 'su -', password, stdin: 'bootstrap input\n' });
    expect(result.code).toBe(0);
    expect(result.stdout.toString()).toBe('Password: authenticated');
    expect(inputBeforePrompt).toBe('');
    expect(receivedInput).toBe(`${password}\nbootstrap input\n`);

    const error = await rejected(manager.run({ command: 'fail-after-password', password }));
    expect(ptyRequests).toBe(2);
    expect(error).toBeInstanceOf(SSHTransportError);
    expect(error.message).not.toContain(password);
  }, 10000);

  it('returns output and status only when SSH reports an exit status', async () => {
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        const stream = acceptExec();
        stream.write('stdout data');
        stream.stderr.write('stderr data');
        stream.exit(7);
        stream.end();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();

    const result = await manager.run({ command: 'status-seven' });

    expect(result).toEqual({
      stdout: Buffer.from('stdout data'),
      stderr: Buffer.from('stderr data'),
      code: 7,
    });
  }, 10000);

  it('waits for exit status when the server sends output EOF first', async () => {
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        const stream = acceptExec();
        stream.write('completed output');
        // ssh2's server convenience API closes on end, so send the valid EOF packet directly.
        (client as any)._protocol.channelEOF(stream.outgoing.id);
        setTimeout(() => { stream.exit(7); stream.end(); }, 50);
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();
    expect(await manager.run({ command: 'eof-before-status' })).toEqual({
      stdout: Buffer.from('completed output'), stderr: Buffer.alloc(0), code: 7,
    });
  }, 10000);

  it('treats a channel close without exit status as a recoverable transport failure', async () => {
    const server = await startSshServer(client => {
      authenticatedClient(client, acceptExec => {
        const stream = acceptExec();
        stream.write('partial output');
        stream.end();
      });
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();

    const error = await rejected(manager.run({ command: 'no-exit-status' }));

    expect(error).toBeInstanceOf(SSHTransportError);
    expect(isRecoverable(error)).toBe(true);
  }, 10000);

  it('does not classify an online server exec rejection as recoverable', async () => {
    const server = await startSshServer(client => {
      authenticatedClient(client, (_acceptExec, rejectExec) => rejectExec());
    });
    closeServer = server.close;
    manager = managerFor(server.port);
    await manager.connect();

    const error = await rejected(manager.run({ command: 'rejected-command' }));

    expect(isRecoverable(error)).toBe(false);
    expect(manager.isConnected()).toBe(true);
  }, 10000);

  it('classifies network and SSH transport failures without retrying permanent DNS errors', () => {
    expect(isRecoverable(Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isRecoverable(new Error('No response from server'))).toBe(true);
    expect(isRecoverable(Object.assign(new Error('name lookup failed'), { code: 'ENOTFOUND' }))).toBe(false);
  });
});
