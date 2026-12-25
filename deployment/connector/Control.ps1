param([Parameter(Mandatory)][ValidateSet('Recover','Status','Stop','Logs','Uninstall','Setup')]$Operation)
$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = 'Stockbridge Connector ' + $identity.User.Value
$recoveryName = 'Stockbridge Connector Recovery ' + $identity.User.Value
$installDir = Join-Path $env:LOCALAPPDATA 'Stockbridge Connector'
$logs = Join-Path $installDir 'logs'
$config = Join-Path $installDir 'connection.json'
$node = Join-Path $installDir 'node.exe'
$helper = Join-Path $installDir 'connector.mjs'
$launcher = Join-Path $installDir 'Stockbridge.Connector.exe'
$payload = @('Stockbridge.Connector.exe','node.exe','connector.mjs','LICENSE','Control.ps1')

function Write-ConnectorEvent($Message) {
  try {
    $now = Get-Date
    [IO.Directory]::CreateDirectory($logs) | Out-Null
    $path = Join-Path $logs ('connector-' + $now.ToString('yyyy-MM-dd') + '.log')
    [IO.File]::AppendAllText($path, $now.ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $Message + [Environment]::NewLine)
    $oldest = $now.Date.AddDays(-6).ToString('yyyy-MM-dd')
    Get-ChildItem -LiteralPath $logs -File | Where-Object {
      $_.Name -match '^connector-(\d{4}-\d\d-\d\d)\.log$' -and $Matches[1] -lt $oldest
    } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
  } catch { Write-Warning 'Could not write the connector log.' }
}

function Get-ConnectorTask($Name) {
  try {
    Get-ScheduledTask -TaskPath '\' -TaskName $Name -ErrorAction Stop
  } catch {
    if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') { throw }
  }
}

function Stop-ConnectorTask($Name) {
  $task = Get-ConnectorTask $Name
  if (!$task -or $task.State -notin @('Running','Queued')) { return }
  Stop-ScheduledTask -TaskPath '\' -TaskName $Name
  for ($i = 0; $i -lt 50; $i++) {
    if ((Get-ConnectorTask $Name).State -notin @('Running','Queued')) {
      if ($Name -eq $taskName) { Write-ConnectorEvent 'Connector task stopped.' }
      return
    }
    Start-Sleep -Milliseconds 200
  }
  throw "Windows could not stop $Name. Try again."
}

function Get-RegistrationState {
  if (!(Test-Path -LiteralPath $config -PathType Leaf)) { return 'Missing' }
  try {
    $saved = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($saved.revoked) { return 'Ended' }
    if ($saved.protectedToken -and $saved.origin) { return 'Saved' }
  } catch { return 'Unreadable' }
  return 'Unreadable'
}

function Get-ConnectorResponse {
  if (!(Test-Path -LiteralPath $node) -or !(Test-Path -LiteralPath $helper)) { return }
  # Recovery has no console for a probe to inherit.
  $start = [Diagnostics.ProcessStartInfo]::new($node, ('"' + $helper + '" probe'))
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $probe = [Diagnostics.Process]::Start($start)
  try {
    $result = $probe.StandardOutput.ReadToEnd()
    $probe.WaitForExit()
    if (!$probe.ExitCode) { return $result.Trim() }
  } finally { $probe.Dispose() }
}

function Invoke-ConnectorRecovery {
  $attempts = 0
  $stable = 0
  $initial = $true
  Write-ConnectorEvent 'Checking connector startup or resume.'
  while ($stable -lt 4) {
    if ((Get-RegistrationState) -ne 'Saved') {
      Write-ConnectorEvent 'Registration unavailable. Check Status.cmd before registering again.'
      return
    }
    $worker = Get-ConnectorTask $taskName
    if (!$worker) { throw 'Missing worker task. Run Restart.cmd.' }
    if ($worker.State -eq 'Running' -and (Get-ConnectorResponse)) {
      if (!$initial) { $stable++ }
    } else {
      $stable = 0
      $exitCode = (Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\').LastTaskResult
      if (!$initial -or $worker.State -eq 'Running') {
        if ($attempts -ge 5) {
          Write-ConnectorEvent "Recovery exhausted (task result $exitCode). Run Restart.cmd."
          return
        }
        $attempts++
        Write-ConnectorEvent "Recovery attempt $attempts of 5 (task result $exitCode)."
      }
      try {
        Stop-ConnectorTask $taskName
        Start-ScheduledTask -TaskName $taskName -TaskPath '\'
      } catch { Write-ConnectorEvent 'Windows could not restart the connector.' }
    }
    $initial = $false
    if ($stable -lt 4) { Start-Sleep -Seconds 30 }
  }
  Write-ConnectorEvent 'Connector responsive for two minutes. Recovery checks ended.'
}

function Show-TaskResult($Name, $Task, $Label) {
  $result = (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $Name).LastTaskResult
  Write-Host ("$Label result  0x{0:X8}" -f $result)
  if ($Task.State -ne 'Ready') { return }
  if ($result -eq 3) {
    Write-Host "$Label failed to set up the Windows process group. Run Restart.cmd or contact support."
  } elseif ($result -eq 4) {
    Write-Host "$Label could not launch its background process. Check the extracted package and run Restart.cmd."
  }
}

function Show-ConnectorStatus {
  $worker = Get-ConnectorTask $taskName
  $recovery = Get-ConnectorTask $recoveryName
  $registration = Get-RegistrationState
  $missing = @($payload | Where-Object { !(Test-Path -LiteralPath (Join-Path $installDir $_) -PathType Leaf) })
  Write-Host "Windows user   $($identity.Name)"
  Write-Host "Registration   $registration"
  if ($worker) {
    Write-Host "Worker task    $($worker.State)"
    Show-TaskResult $taskName $worker 'Worker'
  }
  if ($recovery) {
    Write-Host "Recovery task  $($recovery.State)"
    Show-TaskResult $recoveryName $recovery 'Recovery'
  }
  if ($missing.Count -or !$worker -or !$recovery -or $worker.State -eq 'Disabled' -or $recovery.State -eq 'Disabled') {
    Write-Host 'Installation missing or incomplete. Run Restart.cmd from the extracted package.'
  } elseif ($registration -ne 'Saved') {
    Write-Host 'Check the Windows account. Use Install.cmd -Reconnect if registration is needed.'
  } elseif ($worker.State -ne 'Running') {
    Write-Host 'Connector stopped. Run Restart.cmd to start it now.'
  } elseif ($response = Get-ConnectorResponse) {
    Write-Host "Connector responsive. $response. Check Connections for the last stock read."
  } else {
    Write-Host 'No local response. If startup has finished, run Restart.cmd.'
  }
  Write-Host "Logs           $logs"
  if (Test-Path -LiteralPath $logs) {
    Get-ChildItem -LiteralPath $logs -File -Filter 'connector-*.log' | Sort-Object Name |
      Select-Object -Last 2 | ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 5 } | Select-Object -Last 5
  }
}

function Uninstall-Connector {
  Write-Host "Remove the local connector for $($identity.Name)? Hosted data and the designated computer stay in the workspace."
  Write-Host '1  Uninstall and keep registration and logs for reinstall (recommended)'
  Write-Host '2  Also erase local registration and logs. Reinstall requires owner sign-in and replacement confirmation.'
  $choice = Read-Host 'Type 1 or 2 to confirm, or press Enter to cancel'
  if ($choice -notin @('1','2')) { Write-Host 'Cancelled.'; return }
  foreach ($name in @($recoveryName,$taskName)) {
    if (Get-ConnectorTask $name) {
      Stop-ConnectorTask $name
      Unregister-ScheduledTask -TaskPath '\' -TaskName $name -Confirm:$false
    }
  }
  foreach ($file in $payload) {
    $path = Join-Path $installDir $file
    if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
  }
  if ($choice -eq '2') {
    if (Test-Path -LiteralPath $installDir) {
      Get-ChildItem -LiteralPath $installDir -File -Force | Where-Object {
        $_.Name -match '^connection\.json\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$'
      } | ForEach-Object { Remove-Item -LiteralPath $_.FullName }
    }
    if (Test-Path -LiteralPath $config -PathType Leaf) { Remove-Item -LiteralPath $config }
    if (Test-Path -LiteralPath $logs) {
      Get-ChildItem -LiteralPath $logs -File | Where-Object { $_.Name -match '^connector-\d{4}-\d\d-\d\d\.log$' } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName }
      if (!(Get-ChildItem -LiteralPath $logs -Force)) { [IO.Directory]::Delete($logs) }
    }
    if ((Test-Path -LiteralPath $installDir) -and !(Get-ChildItem -LiteralPath $installDir -Force)) {
      [IO.Directory]::Delete($installDir)
    }
  }
  Write-Host 'Local connector removed. No changes were made to the hosted workspace.'
}

foreach ($folder in @($installDir,$logs)) {
  if ((Test-Path -LiteralPath $folder) -and ((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The connector folder must be a regular local directory.'
  }
}
switch ($Operation) {
  'Recover' {
    try { Invoke-ConnectorRecovery }
    catch { Write-ConnectorEvent 'Recovery failed. Run Restart.cmd from the extracted package.'; throw }
  }
  'Logs' {
    if (Test-Path -LiteralPath $logs) { Invoke-Item -LiteralPath $logs }
    else { Write-Host 'No connector logs yet.' }
  }
  'Status' { Show-ConnectorStatus }
  'Stop' {
    Stop-ConnectorTask $recoveryName
    Stop-ConnectorTask $taskName
    if (Test-Path -LiteralPath $installDir) { Write-ConnectorEvent 'Stopped by user.' }
    Write-Host 'Stopped until sign-in, wake or Restart.cmd.'
  }
  'Uninstall' { Uninstall-Connector }
  'Setup' { return }
}
