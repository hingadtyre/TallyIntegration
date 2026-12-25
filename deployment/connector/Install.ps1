param([switch]$Reconnect)
. (Join-Path $PSScriptRoot 'Control.ps1') -Operation Setup
foreach ($file in $payload) {
  if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot $file) -PathType Leaf)) {
    throw 'Extract the complete Stockbridge connector ZIP and run the command again.'
  }
}
# Verify the packaged runtime before stopping a working installation.
& (Join-Path $PSScriptRoot 'node.exe') (Join-Path $PSScriptRoot 'connector.mjs') --version
if ($LASTEXITCODE) { throw 'The packaged connector could not start.' }
$registrationState = Get-RegistrationState
if ($registrationState -eq 'Saved' -and !$Reconnect) {
  & (Join-Path $PSScriptRoot 'node.exe') (Join-Path $PSScriptRoot 'connector.mjs') verify-registration
  if ($LASTEXITCODE) {
    throw 'Could not unlock registration. Check the installing Windows user. To register again, run Install.cmd -Reconnect.'
  }
}
$user = $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
# TASK_INSTANCES_STOP_EXISTING starts a fresh check window if the PC slept
# during the last one. Only the monitor is replaced, never a healthy worker.
$recoverySettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$recoverySettings.CimInstanceProperties['MultipleInstances'].Value = [uint16]3
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $helper + '" run') -WorkingDirectory $installDir
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
# Windows reports resume through different providers on different power plans.
$eventClass = Get-CimClass -Namespace 'Root/Microsoft/Windows/TaskScheduler' -ClassName MSFT_TaskEventTrigger
$resume = New-CimInstance -ClientOnly -CimClass $eventClass -Property @{
  Enabled = $true
  Subscription = @'
<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[(Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1) or (Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=107 or EventID=507))]]</Select></Query></QueryList>
'@
}
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + (Join-Path $installDir 'Control.ps1') + '" -Operation Recover'
$monitor = New-ScheduledTaskAction -Execute $shell -Argument $arguments -WorkingDirectory $installDir
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Stop-ConnectorTask $recoveryName
Stop-ConnectorTask $taskName
try {
  foreach ($name in $payload) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $installDir $name) -Force
  }
  if ($registrationState -ne 'Saved' -or $Reconnect) {
    $origin = Read-Host 'Stockbridge workspace HTTPS address'
    $endpoint = Read-Host 'Local Tally address (Enter for http://127.0.0.1:9000)'
    if (!$endpoint) { $endpoint = 'http://127.0.0.1:9000' }
    $username = Read-Host 'Stockbridge workspace username'
    if ([string]::IsNullOrWhiteSpace($username)) { throw 'Enter your Stockbridge workspace username.' }
    $password = Read-Host 'Stockbridge workspace password' -AsSecureString
    if (!$password.Length) { throw 'Enter your Stockbridge workspace password.' }
    $login = [PSCredential]::new($username, $password)
    Write-Host 'Checking the companies open in Tally and registering this computer...'
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    @{origin=$origin; endpoint=$endpoint; username=$login.UserName; password=$login.GetNetworkCredential().Password} | ConvertTo-Json -Compress | & $node $helper register
    if ($LASTEXITCODE) { throw 'Registration failed. Check the Tally company and workspace login.' }
    Write-Host 'Open Connections in Stockbridge and confirm this computer.'
  }
  Register-ScheduledTask -TaskPath '\' -TaskName $recoveryName -Action $monitor -Trigger @($logon,$resume) -Settings $recoverySettings -Principal $principal -Force | Out-Null
  Register-ScheduledTask -TaskPath '\' -TaskName $taskName -Action $action -Settings $settings -Principal $principal -Force | Out-Null
  Start-ScheduledTask -TaskPath '\' -TaskName $recoveryName
  Write-Host 'Installation complete. Background startup requested.'
  Write-Host 'The connector runs independently of this window while you are signed in to Windows.'
  Write-Host 'You can close this window. Run Status.cmd to verify startup.'
} catch {
  Write-ConnectorEvent 'Setup incomplete. Check the package and run Restart.cmd.'
  if ((Get-RegistrationState) -eq 'Saved' -and (Get-ConnectorTask $taskName)) {
    Start-ScheduledTask -TaskPath '\' -TaskName $taskName
  }
  throw
}
