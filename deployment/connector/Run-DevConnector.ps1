param([switch]$Register)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$dev = Join-Path $root '.cache/hosted-dev'
$package = Join-Path $root 'releases/Stockbridge-Connector.zip'
$worker = Join-Path $dev 'extracted'
$env:NODE_EXTRA_CA_CERTS = (Resolve-Path (Join-Path $dev 'localhost.pem')).Path
$env:LOCALAPPDATA = Join-Path $dev 'connector-profile'
$env:STOCKBRIDGE_CONNECTOR_ALLOWED_ENDPOINT = 'http://127.0.0.1:19000/'
$profileDir = Join-Path $env:LOCALAPPDATA 'Stockbridge Connector'
New-Item -ItemType Directory -Path $profileDir,$worker -Force | Out-Null
& tar.exe -xf $package -C $worker
if ($LASTEXITCODE) { throw 'Failed to extract the development connector package.' }
$node = Join-Path $worker 'node.exe'
$helper = Join-Path $worker 'connector.mjs'
if ($Register -or !(Test-Path (Join-Path $profileDir 'connection.json'))) {
  $login = Get-Credential -UserName developer -Message 'Sign in to the local test shop'
  if (!$login) { throw 'Sign-in cancelled.' }
  $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  @{origin='https://127.0.0.1:18443'; username=$login.UserName; password=$login.GetNetworkCredential().Password; endpoint=$env:STOCKBRIDGE_CONNECTOR_ALLOWED_ENDPOINT} | ConvertTo-Json -Compress | & $node $helper register
  if ($LASTEXITCODE) { throw 'The development connector registration failed.' }
  Write-Host 'Select Pilot fixture in Connections and confirm this computer.'
}
& $node $helper run
exit $LASTEXITCODE
