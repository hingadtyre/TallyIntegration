# Called only on an extracted test package. Build the real task definitions, but
# simulate the scheduler in memory. Never register, inspect or stop a real task.
param([Parameter(Mandatory)]$Package)
$ErrorActionPreference = 'Stop'
Import-Module ScheduledTasks
$env:LOCALAPPDATA = Join-Path $Package ('test-' + [guid]::NewGuid())
$folder = Join-Path $env:LOCALAPPDATA 'Stockbridge Connector'
New-Item -ItemType Directory -Path $folder -Force | Out-Null
$registration = Join-Path $folder 'connection.json'
Add-Type -AssemblyName System.Security
$origin = 'https://fixture.invalid'
$protected = [System.Security.Cryptography.ProtectedData]::Protect(
  [Text.Encoding]::UTF8.GetBytes(('a' * 64)), [Text.Encoding]::UTF8.GetBytes($origin), 'CurrentUser')
$fixture = @{origin=$origin;protectedToken=[Convert]::ToBase64String($protected)} | ConvertTo-Json
[IO.File]::WriteAllText($registration, $fixture)
$tasks = @{}
$script:starts = 0
$script:ticks = 0
$mockAnswer = ''
function Assert-Condition($Test,$Message) { if (!$Test) { throw $Message } }
function Read-Host { return $mockAnswer }
function Get-ScheduledTask($TaskName,$TaskPath) {
  if ($denyLookup) { throw 'Task query denied' }
  return $tasks[$TaskName]
}
function Get-ScheduledTaskInfo($TaskName,$TaskPath) {
  if ($TaskName -eq $recoveryName -and $recoveryFailure) { return @{LastTaskResult = $recoveryFailure} }
  return @{LastTaskResult = -1073741510}
}
function Stop-ScheduledTask($TaskName,$TaskPath) { $tasks[$TaskName].State = 'Ready' }
function Start-ScheduledTask($TaskName,$TaskPath) {
  $tasks[$TaskName].State = 'Running'
  if ($TaskName -notmatch 'Recovery') { $script:starts++ }
}
function Unregister-ScheduledTask($TaskName,$TaskPath,[switch]$Confirm) { $tasks.Remove($TaskName) }
function Register-ScheduledTask($TaskName,$TaskPath,$Action,$Trigger,$Settings,$Principal,[switch]$Force) {
  $options = @{Action=$Action;Settings=$Settings;Principal=$Principal}
  if ($Trigger) { $options.Trigger = $Trigger }
  $tasks[$TaskName] = @{State='Ready'; Definition=(New-ScheduledTask @options)}
}
function Start-Sleep($Seconds) {
  Assert-Condition ($Seconds -eq 30) 'Unexpected recovery interval.'
  $script:ticks++
  if ($exitDuringStart -and $script:ticks -eq 1) { $tasks[$taskName].State = 'Ready' }
  Assert-Condition ($script:ticks -lt 20) 'Recovery did not terminate.'
}
$installScript = Join-Path $Package 'Install.ps1'
$controls = Join-Path $Package 'Control.ps1'
foreach ($command in 'Get-ScheduledTask','Get-ScheduledTaskInfo','Stop-ScheduledTask','Start-ScheduledTask','Register-ScheduledTask','Unregister-ScheduledTask') {
  Assert-Condition ((Get-Command $command).ScriptBlock.File -eq $PSCommandPath) "Missing scheduler simulation: $command"
}
& $installScript
. $controls -Operation Setup
New-Item -ItemType Directory -Path $logs -Force | Out-Null
$expired = Join-Path $logs ('connector-' + (Get-Date).AddDays(-7).ToString('yyyy-MM-dd') + '.log')
$retained = Join-Path $logs ('connector-' + (Get-Date).AddDays(-6).ToString('yyyy-MM-dd') + '.log')
Set-Content -LiteralPath $expired -Value 'expired'
Set-Content -LiteralPath $retained -Value 'retained'
Write-ConnectorEvent 'Testing retention.'
Assert-Condition (!(Test-Path $expired) -and (Test-Path $retained)) 'Keep seven local calendar days of logs.'
Assert-Condition ($tasks.Count -eq 2 -and $tasks[$recoveryName].State -eq 'Running') 'Expected two tasks and active recovery.'
$workerAction = $tasks[$taskName].Definition.Actions[0]
$recoveryAction = $tasks[$recoveryName].Definition.Actions[0]
Assert-Condition ($workerAction.Execute -eq $node -and $workerAction.Arguments -eq ('"' + $helper + '" run') -and $workerAction.WorkingDirectory -eq $installDir) 'Wrong worker task.'
Assert-Condition ($recoveryAction.Execute -like '*powershell.exe' -and $recoveryAction.Arguments -match 'WindowStyle Hidden' -and $recoveryAction.Arguments -match 'Operation Recover' -and $recoveryAction.WorkingDirectory -eq $installDir) 'Wrong recovery task.'
Assert-Condition ((Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath $helper)) 'Missing installed connector.'
$triggers = $tasks[$recoveryName].Definition.Triggers
Assert-Condition ($triggers.Count -eq 2 -and $triggers[1].Subscription -match 'Power-Troubleshooter') 'Missing logon or wake trigger.'
Assert-Condition (!$tasks[$taskName].Definition.Settings.RestartCount) 'Worker should not restart outside recovery.'
Assert-Condition ($tasks[$recoveryName].Definition.Settings.CimInstanceProperties['MultipleInstances'].Value -eq 3) 'Wake must restart the recovery window.'
Assert-Condition ($tasks[$taskName].Definition.Settings.CimInstanceProperties['MultipleInstances'].Value -eq 2) 'Worker must ignore overlapping starts.'
# A bad update must fail before the working tasks or their registration are touched.
$packagedHelper = Join-Path $Package 'connector.mjs'
$original = [IO.File]::ReadAllBytes($packagedHelper)
try {
  [IO.File]::WriteAllText($packagedHelper, 'process.exit(21);')
  & $installScript
  throw 'An unusable connector was accepted.'
} catch {
  if ($_.Exception.Message -notmatch 'packaged connector could not start') { throw }
} finally {
  [IO.File]::WriteAllBytes($packagedHelper, $original)
}
Assert-Condition ($tasks[$recoveryName].State -eq 'Running' -and (Get-RegistrationState) -eq 'Saved') 'Failed update disrupted the installation.'
# Simulate a launch failure after Windows accepted the recovery request.
$recoveryFailure = 4
$tasks[$recoveryName].State = 'Ready'
$status = (& $controls -Operation Status 6>&1) -join ' '
Assert-Condition ($status -match 'Recovery result  0x00000004' -and $status -match 'Recovery stopped with an error') 'Missing recovery failure diagnosis.'
$recoveryFailure = $null
$tasks[$recoveryName].State = 'Running'
function Get-ConnectorResponse { return 'Retrying workspace connection' }
Invoke-ConnectorRecovery
Assert-Condition ($script:ticks -eq 4 -and $script:starts -eq 1) 'Offline worker did not stabilize after two minutes.'
$script:ticks = 0
function Get-ConnectorResponse { if ($script:ticks -ne 1) { return 'Workspace connected' } }
Invoke-ConnectorRecovery
Assert-Condition ($script:ticks -eq 5 -and $script:starts -eq 2) 'Failed to recover an unresponsive worker.'
$script:ticks = 0
function Get-ConnectorResponse { return $null }
Invoke-ConnectorRecovery
Assert-Condition ($script:starts -eq 7 -and $script:ticks -eq 5) 'Wrong recovery budget.'
$script:ticks = 0
$exitDuringStart = $true
function Get-ConnectorResponse { return 'Workspace connected' }
Invoke-ConnectorRecovery
Assert-Condition ($script:starts -eq 8 -and $script:ticks -eq 5) 'A task that exited just after launch was not restarted.'
& $controls -Operation Stop
Assert-Condition ($tasks[$taskName].State -eq 'Ready' -and $tasks[$recoveryName].State -eq 'Ready') 'Stop did not cancel both tasks.'
[IO.File]::WriteAllText($registration, '{"origin":"https://fixture.invalid","protectedToken":"damaged"}')
try {
  & $installScript
  throw 'A damaged credential must be reported.'
} catch { if ($_.Exception.Message -notmatch 'Install.cmd -Reconnect') { throw } }
[IO.File]::WriteAllText($registration, $fixture)
$tasks.Remove($taskName)
Remove-Item -LiteralPath $node
Set-Content -LiteralPath $helper -Value 'damaged'
& $installScript
Assert-Condition ($tasks.Count -eq 2 -and (Test-Path $node) -and (Get-Item $helper).Length -gt 100) 'Repair failed.'
& $controls -Operation Uninstall
Assert-Condition ($tasks.Count -eq 2) 'Uninstall cancellation failed.'
$mockAnswer = '1'
$legacyLauncher = Join-Path $installDir 'Stockbridge.Connector.exe'
[IO.File]::WriteAllText($legacyLauncher, 'old launcher fixture')
& $controls -Operation Uninstall
Assert-Condition ($tasks.Count -eq 0 -and !(Test-Path $helper) -and !(Test-Path $node) -and !(Test-Path $legacyLauncher) -and (Test-Path $registration)) 'Uninstall did not clean up or preserve registration.'
& $installScript
$other = Join-Path $logs 'unrelated.txt'
Assert-Condition (Get-ChildItem -LiteralPath $logs -File -Filter 'connector-*.log') 'Recovery log missing.'
Set-Content -LiteralPath $other -Value 'preserve'
$mockAnswer = '2'
$denyLookup = $true
try {
  & $controls -Operation Uninstall
  throw 'Uninstall ignored a task lookup failure.'
} catch { if ($_.Exception.Message -ne 'Task query denied') { throw } }
Assert-Condition ((Test-Path $registration) -and $tasks.Count -eq 2) 'Failed lookup must preserve the installation.'
$denyLookup = $false
$pending = "$registration.$([guid]::NewGuid()).tmp"
Set-Content -LiteralPath $pending -Value 'incomplete'
& $controls -Operation Uninstall
Assert-Condition (!(Test-Path $pending)) 'Interrupted registration left behind.'
Assert-Condition ($tasks.Count -eq 0) 'Scheduled tasks left behind.'
Assert-Condition (!(Test-Path $registration)) 'Registration left behind.'
Assert-Condition (!(Get-ChildItem -LiteralPath $logs -File -Filter 'connector-*.log')) 'Connector logs left behind.'
Assert-Condition (Test-Path $other) 'An unrelated file was removed.'
Write-Host 'Verified installer task definitions and simulated recovery, stop, repair and uninstall.'
