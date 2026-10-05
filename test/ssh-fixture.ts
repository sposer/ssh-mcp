import { generateKeyPairSync } from 'crypto';
import { spawn } from 'child_process';
import { Connection, Server } from 'ssh2';

export async function startSshServer(onConnection: (client: Connection) => void) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' });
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
      for (const client of clients) client.end();
    }),
  };
}

export async function startShellServer(options: {
  home: string;
  onConnection?: () => void;
  disconnect?: (response: string) => boolean;
}) {
  return startSshServer(client => {
    options.onConnection?.();
    client.on('authentication', context => context.accept());
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const child = process.platform === 'win32'
            ? spawn('cmd.exe', ['/s', '/c', info.command], { cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'] })
            : spawn('sh', ['-c', info.command], { cwd: options.home, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: options.home } });
          let disconnected = false;
          child.stdout.on('data', (data: Buffer) => {
            if (disconnected) return;
            if (options.disconnect?.(data.toString())) {
              disconnected = true;
              client.end();
            } else if (!stream.destroyed) stream.write(data);
          });
          child.stderr.on('data', (data: Buffer) => { if (!stream.destroyed) stream.stderr.write(data); });
          stream.on('data', data => { if (!child.stdin.destroyed) child.stdin.write(data); });
          stream.on('end', () => child.stdin.end());
          stream.on('close', () => child.kill());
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
}
