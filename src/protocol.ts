export interface ControlRequest {
  action: 'init' | 'start' | 'query' | 'clean' | 'heartbeat' | 'stop' | 'su';
  instanceId: string;
  stateDir?: string;
  directory?: string;
  generation?: string;
  taskId?: string;
  command?: string;
  mode?: 'exec' | 'su';
  inputLength?: number;
  stdoutOffset?: number;
  stderrOffset?: number;
  cleanupAge: number;
}

export interface ControlCommand {
  command: string;
  stdin?: string;
  pty?: boolean;
  password?: string;
}

export interface ControlResponse {
  phase: 'ready' | 'queued' | 'running' | 'finished' | 'missing' | 'unknown' | 'cleaned' | 'retained' | 'stopped' | 'elevated' | 'input-needed' | 'error';
  directory?: string;
  generation?: string;
  code?: number;
  stdout?: string;
  stderr?: string;
  stdoutSize?: number;
  stderrSize?: number;
  message?: string;
}

export function parseControlResponse(stdout: Buffer): ControlResponse {
  const line = stdout.toString('utf8').split(/\r?\n/).reverse().find(line => line.startsWith('SSH_MCP '));
  if (!line) throw new Error('Remote task controller returned no response');
  return JSON.parse(line.slice(8)) as ControlResponse;
}

export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
