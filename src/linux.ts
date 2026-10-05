import common from './linux/common.sh' with { type: 'text' };
import control from './linux/control.sh' with { type: 'text' };
import runner from './linux/runner.sh' with { type: 'text' };
import { quoteShell, type ControlCommand, type ControlRequest } from './protocol';

export function linuxControl(request: ControlRequest): ControlCommand {
  const argumentsList = [
    request.action,
    request.instanceId,
    request.stateDir ?? '',
    request.directory ?? '',
    request.generation ?? '',
    request.taskId ?? '',
    request.command ?? '',
    request.mode ?? 'exec',
    String(request.inputLength ?? 0),
    String(request.stdoutOffset ?? 0),
    String(request.stderrOffset ?? 0),
    String(request.cleanupAge === 0 ? 0 : Math.max(1, Math.ceil(request.cleanupAge / 1000))),
    common + '\n' + runner,
  ];
  return {
    command: `sh -c ${quoteShell(common + '\n' + control)} ssh-mcp ${argumentsList.map(quoteShell).join(' ')}`,
    pty: request.action === 'su',
  };
}
