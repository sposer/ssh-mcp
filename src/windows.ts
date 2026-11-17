import { gzipSync } from 'node:zlib';
import type { ControlCommand, ControlRequest } from './protocol';

const controllerSource = String.raw`
param([switch]$Runner)
$ErrorActionPreference = 'Stop'
$Utf8 = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $Utf8

class InstanceLock : IDisposable {
  [Threading.Mutex]$Mutex
  [bool]$Held
  InstanceLock([string]$Id, [int]$Timeout) {
    $this.Mutex = [Threading.Mutex]::new($false, 'Global\ssh-mcp-' + $Id)
    try { $this.Held = $this.Mutex.WaitOne($Timeout) } catch [Threading.AbandonedMutexException] { $this.Held = $true }
  }
  [void]Dispose() {
    if ($this.Held) { $this.Mutex.ReleaseMutex() }
    $this.Mutex.Dispose()
  }
}
# decision: use a native cross-session mutex; not lock a file in the instance because Windows cannot retire that directory while the lock handle is open.

function Write-Atomic([string]$Path, $Value, [switch]$Text) {
  $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N')
  try {
    $content = if ($Text) { [string]$Value } else { ConvertTo-Json -InputObject $Value -Compress -Depth 6 }
    [IO.File]::WriteAllText($temporary, $content, $Utf8)
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $Path) }
  } finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
  }
}
function Read-Json([string]$Path) { return ([IO.File]::ReadAllText($Path, $Utf8) | ConvertFrom-Json) }
function Get-Boot { return (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().Ticks.ToString() }
function Get-Identity([Diagnostics.Process]$Process) { return @{ pid = $Process.Id; birth = $Process.StartTime.ToUniversalTime().Ticks } }
function Test-Identity($Identity) {
  try {
    $process = [Diagnostics.Process]::GetProcessById([int]$Identity.pid)
    try { return ($process.StartTime.ToUniversalTime().Ticks -eq [long]$Identity.birth) }
    finally { $process.Dispose() }
  } catch [ArgumentException] { return $false }
    catch [InvalidOperationException] { return $false }
    catch { return $true }
}
function Test-Receipt([string]$Directory, [string]$Id) {
  $path = Join-Path $Directory 'receipts'
  return ([IO.File]::Exists($path) -and ([IO.File]::ReadAllLines($path, $Utf8) -ccontains $Id))
}
function Test-Claim([string]$Job, $Instance) {
  $path = Join-Path $Job 'claim.json'
  if (-not [IO.File]::Exists($path)) { return $false }
  try {
    $claim = Read-Json $path
    if (Test-Identity $claim.monitor) { return $true }
    if ($claim.child) { return (Test-Identity $claim.child) }
    if ($claim.failedBeforeStart -or [IO.File]::Exists((Join-Path $Job 'result.json'))) { return $false }
    # decision: retain an indeterminate launch until reboot; not add a suspended-process Win32 launcher because the independent CIM monitor covers SSH transport loss.
    # revisit when runner-crash recovery without reboot is required.
    return ($Instance.boot -eq (Get-Boot))
  } catch { return $true }
}
function Test-Active([string]$Directory, $Instance) {
  foreach ($entry in Get-ChildItem -LiteralPath $Directory -Directory) {
    if (Test-Claim $entry.FullName $Instance) { return $true }
  }
  return $false
}
function Remove-Expired([string]$Root, [string]$Own, [long]$Enabled) {
  if ($Enabled -eq 0) { return }
  foreach ($entry in Get-ChildItem -LiteralPath $Root -Directory) {
    if ($entry.FullName -eq $Own) { continue }
    $path = Join-Path $entry.FullName 'instance.json'
    if (-not [IO.File]::Exists($path)) { continue }
    $lock = $null
    try {
      $instance = Read-Json $path
      if ($instance.format -ne 'ssh-mcp/1') { continue }
      $lock = [InstanceLock]::new([string]$instance.id, 0)
      if (-not $lock.Held -or -not [IO.File]::Exists($path)) { continue }
      $instance = Read-Json $path
      if ($instance.age -eq 0) { continue }
      $lease = [IO.File]::GetLastWriteTimeUtc((Join-Path $entry.FullName 'lease'))
      if (([DateTime]::UtcNow - $lease).TotalMilliseconds -lt $instance.age -or (Test-Active $entry.FullName $instance)) { continue }
      $trash = Join-Path $Root ('.gc-' + [Guid]::NewGuid().ToString('N'))
      [IO.Directory]::Move($entry.FullName, $trash)
      [IO.Directory]::Delete($trash, $true)
    } catch { } finally { if ($lock) { $lock.Dispose() } }
  }
}
function Quote-Argument([string]$Value) {
  $builder = [Text.StringBuilder]::new()
  [void]$builder.Append('"')
  $slashes = 0
  foreach ($character in $Value.ToCharArray()) {
    if ($character -eq [char]92) { $slashes++ }
    elseif ($character -eq [char]34) {
      [void]$builder.Append([char]92, (2 * $slashes + 1)); [void]$builder.Append([char]34); $slashes = 0
    } else {
      if ($slashes) { [void]$builder.Append([char]92, $slashes); $slashes = 0 }
      [void]$builder.Append($character)
    }
  }
  if ($slashes) { [void]$builder.Append([char]92, (2 * $slashes)) }
  [void]$builder.Append('"')
  return $builder.ToString()
}
function Get-Phase([string]$Job, $Instance) {
  if (-not [IO.Directory]::Exists($Job)) { return 'missing' }
  if ([IO.File]::Exists((Join-Path $Job 'result.json'))) { return 'finished' }
  if ($Instance.boot -ne (Get-Boot)) { return 'unknown' }
  if (-not [IO.File]::Exists((Join-Path $Job 'claim.json'))) { return 'queued' }
  if (Test-Claim $Job $Instance) { return 'running' }
  # Publication may occur between the initial result check and the process liveness check.
  if ([IO.File]::Exists((Join-Path $Job 'result.json'))) { return 'finished' }
  return 'unknown'
}
function Read-Chunk([string]$Path, [long]$Offset) {
  if (-not [IO.File]::Exists($Path)) { return '' }
  $stream = [IO.File]::Open($Path, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try {
    if ($Offset -ge $stream.Length) { return '' }
    [void]$stream.Seek($Offset, 'Begin')
    $bytes = [byte[]]::new([Math]::Min(65536, $stream.Length - $Offset))
    $count = $stream.Read($bytes, 0, $bytes.Length)
    return [Convert]::ToBase64String($bytes, 0, $count)
  } finally { $stream.Dispose() }
}
function Get-Size([string]$Path) {
  if ([IO.File]::Exists($Path)) { return [long]([IO.FileInfo]::new($Path)).Length }
  return 0
}
function Start-Monitor($Request, [string]$Directory, [string]$Job) {
  $context = @{ request = $Request; job = $Job; input = $global:InputBytes }
  $environment = [Collections.Generic.List[string]]::new()
  foreach ($key in [Environment]::GetEnvironmentVariables().Keys) {
    if (-not ([string]$key).StartsWith('=') -and $key -ne 'SSH_MCP_RUNNER') {
      $environment.Add($key + '=' + [Environment]::GetEnvironmentVariable($key))
    }
  }
  $context.input = [Convert]::ToBase64String([byte[]]$global:InputBytes)
  $environment.Add('SSH_MCP_RUNNER=' + (ConvertTo-Json -InputObject $context -Compress -Depth 6))
  # decision: create the detached monitor without a console; not hide its window after creation because that still permits a visible flash.
  # CREATE_BREAKAWAY_FROM_JOB | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
    CreateFlags = [uint32]0x09000400; EnvironmentVariables = [string[]]$environment.ToArray()
  }
  $powershell = (Get-Process -Id $PID).Path
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = (Quote-Argument $powershell) + ' -NoLogo -NoProfile -NonInteractive -File ' + (Quote-Argument (Join-Path $Directory 'controller.ps1')) + ' -Runner'
    CurrentDirectory = [Environment]::CurrentDirectory; ProcessStartupInformation = $startup
  }
  if ($created.ReturnValue -ne 0) { throw ('Win32_Process.Create failed: ' + $created.ReturnValue) }
}
function Run-Task {
  $context = $env:SSH_MCP_RUNNER | ConvertFrom-Json
  $global:RunnerContext = $context
  Remove-Item Env:\SSH_MCP_RUNNER
  $request = $context.request
  $directory = [string]$request.directory
  $job = [string]$context.job
  if (-not [IO.Directory]::Exists($job)) { return }
  $claimPath = Join-Path $job 'claim.json'
  $own = [Diagnostics.Process]::GetCurrentProcess()
  try { $claim = @{ monitor = Get-Identity $own } } finally { $own.Dispose() }
  $temporary = $claimPath + '.' + $PID
  [IO.File]::WriteAllText($temporary, (ConvertTo-Json -InputObject $claim -Compress -Depth 4), $Utf8)
  try { [IO.File]::Move($temporary, $claimPath) }
  catch { [IO.File]::Delete($temporary); if ([IO.File]::Exists($claimPath)) { return }; throw }
  $lock = $null; $process = $null; $stdout = $null; $stderr = $null; $started = $false
  try {
    $lock = [InstanceLock]::new([string]$request.instanceId, -1)
    if (-not [IO.Directory]::Exists($directory)) { return }
    $instance = Read-Json (Join-Path $directory 'instance.json')
    if ($instance.generation -cne $request.generation -or $instance.boot -ne (Get-Boot) -or (Test-Receipt $directory $request.taskId)) { return }
    $command = Read-Json (Join-Path $job 'request.json')
    $shell = Get-ItemProperty 'HKLM:\SOFTWARE\OpenSSH' -ErrorAction SilentlyContinue
    $shellPath = if ($shell.DefaultShell) { [Environment]::ExpandEnvironmentVariables($shell.DefaultShell) } else { $env:ComSpec }
    $shellName = [IO.Path]::GetFileNameWithoutExtension($shellPath)
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $shellPath; $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.WorkingDirectory = [Environment]::CurrentDirectory
    $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    if ($shellName -in @('powershell', 'pwsh')) {
      $start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command.command))
    } else {
      $option = if ($shell.DefaultShellCommandOption) { $shell.DefaultShellCommandOption } else { '/c' }
      $start.Arguments = $option + ' ' + $command.command
    }
    # decision: disable sink buffering; not add periodic flushes because CopyToAsync must publish small chunks without another polling loop.
    $stdout = [IO.FileStream]::new((Join-Path $job 'stdout'), 'Create', 'Write', 'ReadWrite', 1)
    $stderr = [IO.FileStream]::new((Join-Path $job 'stderr'), 'Create', 'Write', 'ReadWrite', 1)
    $process = [Diagnostics.Process]::new(); $process.StartInfo = $start
    [void]$process.Start(); $started = $true
    $claim.child = Get-Identity $process
    Write-Atomic $claimPath $claim
    $stdoutCopy = $process.StandardOutput.BaseStream.CopyToAsync($stdout)
    $stderrCopy = $process.StandardError.BaseStream.CopyToAsync($stderr)
    $input = [Convert]::FromBase64String($context.input)
    $lock.Dispose(); $lock = $null
    try {
      try { $process.StandardInput.BaseStream.Write($input, 0, $input.Length) }
      finally { $process.StandardInput.Close() }
    } catch [IO.IOException] {
      # A child may close stdin without consuming it. That does not replace its actual exit status or output.
      if (($_.Exception.GetBaseException().HResult -band 0xffff) -notin @(109, 232, 233)) { throw }
    }
    $process.WaitForExit(); $stdoutCopy.GetAwaiter().GetResult(); $stderrCopy.GetAwaiter().GetResult()
    $stdout.Dispose(); $stdout = $null; $stderr.Dispose(); $stderr = $null
    Write-Atomic (Join-Path $job 'result.json') @{ code = $process.ExitCode }
  } catch {
    [IO.File]::WriteAllText((Join-Path $job 'error'), $_.Exception.Message, $Utf8)
    if (-not $started) { $claim.failedBeforeStart = $true; Write-Atomic $claimPath $claim }
  } finally {
    if ($stdout) { $stdout.Dispose() }; if ($stderr) { $stderr.Dispose() }
    if ($process) { $process.Dispose() }; if ($lock) { $lock.Dispose() }
  }
}
function Run-Control {
  $request = $global:Request
  $directory = [string]$request.directory
  if ($request.action -eq 'init') {
    $root = [string]$request.stateDir
    if (-not $root) { $root = Join-Path $env:USERPROFILE '.local\ssh-mcp\tasks' }
    elseif ($root.StartsWith('~/') -or $root.StartsWith('~\')) { $root = Join-Path $env:USERPROFILE $root.Substring(2) }
    $root = [IO.Path]::GetFullPath($root)
    $directory = Join-Path $root $request.instanceId
  }
  $lock = [InstanceLock]::new([string]$request.instanceId, -1)
  $collect = $false
  try {
    $path = Join-Path $directory 'instance.json'
    if ($request.action -eq 'init') {
      [void][IO.Directory]::CreateDirectory($directory)
      if ([IO.File]::Exists($path)) { $instance = Read-Json $path }
      else {
        $instance = @{ format = 'ssh-mcp/1'; id = $request.instanceId; generation = [Guid]::NewGuid().ToString(); boot = Get-Boot; age = $request.cleanupAge }
        Write-Atomic $path $instance
      }
      if (-not [IO.File]::Exists((Join-Path $directory 'controller.ps1'))) { Write-Atomic (Join-Path $directory 'controller.ps1') $global:Source -Text }
      $collect = $true
    } else {
      if (-not [IO.File]::Exists($path)) { return @{ phase = 'missing' } }
      $instance = Read-Json $path
      if ($instance.generation -cne $request.generation) { return @{ phase = 'missing' } }
    }
    [IO.File]::WriteAllText((Join-Path $directory 'lease'), '', $Utf8)
    $job = if ($request.taskId) { Join-Path $directory $request.taskId } else { $null }
    switch ($request.action) {
      'init' { $response = @{ phase = 'ready'; directory = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($directory)); generation = $instance.generation } }
      'heartbeat' { $response = @{ phase = $(if ($instance.boot -eq (Get-Boot)) { 'ready' } else { 'unknown' }) } }
      'start' {
        if (Test-Receipt $directory $request.taskId) { return @{ phase = 'cleaned' } }
        if ($instance.boot -ne (Get-Boot)) { return @{ phase = 'unknown' } }
        if ($global:InputBytes.Length -ne $request.inputLength) { return @{ phase = 'input-needed' } }
        [void][IO.Directory]::CreateDirectory($job)
        $commandPath = Join-Path $job 'request.json'
        if (-not [IO.File]::Exists($commandPath)) { Write-Atomic $commandPath @{ command = $request.command } }
        if (-not [IO.File]::Exists((Join-Path $job 'claim.json'))) { Start-Monitor $request $directory $job }
        $response = @{ phase = 'queued' }
      }
      'query' {
        if (Test-Receipt $directory $request.taskId) { return @{ phase = 'cleaned' } }
        $phase = Get-Phase $job $instance
        $response = @{ phase = $phase; stdout = Read-Chunk (Join-Path $job 'stdout') $request.stdoutOffset; stderr = Read-Chunk (Join-Path $job 'stderr') $request.stderrOffset; stdoutSize = Get-Size (Join-Path $job 'stdout'); stderrSize = Get-Size (Join-Path $job 'stderr') }
        if ($phase -eq 'finished') { $response.code = (Read-Json (Join-Path $job 'result.json')).code }
        if ($phase -eq 'queued' -and [IO.File]::Exists((Join-Path $job 'error'))) { $response = @{ phase = 'error'; message = [IO.File]::ReadAllText((Join-Path $job 'error'), $Utf8) } }
      }
      'clean' {
        if ([IO.File]::Exists((Join-Path $job 'result.json')) -or -not [IO.Directory]::Exists($job)) {
          # A receipt prevents a delayed submission from recreating a retired job.
          if (-not (Test-Receipt $directory $request.taskId)) { [IO.File]::AppendAllText((Join-Path $directory 'receipts'), $request.taskId + [Environment]::NewLine, $Utf8) }
        }
        if (-not (Test-Receipt $directory $request.taskId)) { return @{ phase = 'retained' } }
        if ([IO.Directory]::Exists($job)) { [IO.Directory]::Delete($job, $true) }
        $response = @{ phase = 'cleaned' }; $collect = $true
      }
      'stop' {
        if (-not (Test-Active $directory $instance)) {
          $trash = Join-Path (Split-Path $directory -Parent) ('.gc-' + [Guid]::NewGuid().ToString('N'))
          [IO.Directory]::Move($directory, $trash); [IO.Directory]::Delete($trash, $true)
        }
        $response = @{ phase = 'stopped' }
      }
    }
  } finally { $lock.Dispose() }
  if ($collect) { Remove-Expired (Split-Path $directory -Parent) $directory $request.cleanupAge }
  return $response
}
try {
  if ($Runner) { Run-Task }
  else { [Console]::Out.WriteLine('SSH_MCP ' + (ConvertTo-Json -InputObject (Run-Control) -Compress -Depth 6)) }
} catch {
  if ($Runner -and $global:RunnerContext) { [IO.File]::WriteAllText((Join-Path $global:RunnerContext.job 'error'), $_.Exception.ToString(), $Utf8) }
  else { [Console]::Out.WriteLine('SSH_MCP ' + (ConvertTo-Json -InputObject @{ phase = 'error'; message = $_.Exception.Message } -Compress)) }
}
`;

// decision: send the envelope through stdin; not encode the controller and request in argv because cmd's SSH entrypoint is limited to 8191 characters.
const bootstrap = String.raw`$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);try{$reader=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.Encoding]::UTF8);$envelope=$reader.ReadToEnd()|ConvertFrom-Json;$reader.Dispose();$global:Request=$envelope.request;$global:InputBytes=[Convert]::FromBase64String($envelope.input);if($global:Request.action-eq'init'){$memory=[IO.MemoryStream]::new([Convert]::FromBase64String($envelope.source));$gzip=[IO.Compression.GZipStream]::new($memory,[IO.Compression.CompressionMode]::Decompress);$sourceReader=[IO.StreamReader]::new($gzip,[Text.Encoding]::UTF8);$global:Source=$sourceReader.ReadToEnd();$sourceReader.Dispose()}else{$path=Join-Path $global:Request.directory 'controller.ps1';if(-not[IO.File]::Exists($path)){[Console]::Out.WriteLine('SSH_MCP {"phase":"missing"}');exit};$global:Source=[IO.File]::ReadAllText($path,[Text.UTF8Encoding]::new($false))};Invoke-Expression $global:Source}catch{[Console]::Out.WriteLine('SSH_MCP '+(ConvertTo-Json -InputObject @{phase='error';message=$_.Exception.Message} -Compress))}`;
const encodedBootstrap = Buffer.from(bootstrap, 'utf16le').toString('base64');
const compressedSource = gzipSync(Buffer.from(controllerSource, 'utf8')).toString('base64');

export function windowsControl(request: ControlRequest, input: string | Buffer = ''): ControlCommand {
  return {
    command: `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encodedBootstrap}`,
    stdin: JSON.stringify({ request, input: Buffer.from(input).toString('base64'), source: request.action === 'init' ? compressedSource : undefined }),
  };
}
