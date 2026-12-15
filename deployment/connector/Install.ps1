$ErrorActionPreference = 'Stop'
$installDir = Join-Path $env:LOCALAPPDATA 'Stockbridge Connector'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$taskName = 'Stockbridge Connector ' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$prior = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($prior) { Stop-ScheduledTask -TaskName $taskName }
try {
  foreach ($name in @('node.exe', 'connector.mjs', 'LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination (Join-Path $installDir $name) -Force
  }
  $node = Join-Path $installDir 'node.exe'
  $helper = Join-Path $installDir 'connector.mjs'
  & $node $helper --version
  if ($LASTEXITCODE) { throw 'The connector could not start.' }
  if (!(Test-Path -LiteralPath (Join-Path $installDir 'connection.json')) -or $args -contains '-Reconnect') {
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
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $helper + '" run') -WorkingDirectory $installDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User $user -RunLevel Limited -Force | Out-Null
} finally {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Start-ScheduledTask -TaskName $taskName }
}
