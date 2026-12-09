param(
  [string]$PostgresBin = "C:\Program Files\PostgreSQL\18\bin"
)
$ErrorActionPreference = "Stop"
$appDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$workspace = (Resolve-Path (Join-Path $appDir "..")).Path
$tempRoot = Join-Path $env:TEMP ("relayops-pg-test-" + [guid]::NewGuid().ToString("N"))
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
$listener.Stop()
$serverStarted = $false
$previousDatabaseUrl = $env:DATABASE_URL
$previousRelayOpsTestPort = $env:RELAYOPS_TEST_PORT
$previousRelayOpsBaseUrl = $env:RELAYOPS_BASE_URL
try {
  foreach ($binary in @("initdb.exe", "pg_ctl.exe", "createdb.exe", "psql.exe")) {
    if (-not (Test-Path (Join-Path $PostgresBin $binary))) { throw "Missing $binary under $PostgresBin" }
  }
  & (Join-Path $PostgresBin "initdb.exe") -D $tempRoot -U postgres --auth-local=trust --auth-host=trust
  if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE" }
  & (Join-Path $PostgresBin "pg_ctl.exe") -D $tempRoot -o "-p $port -h 127.0.0.1" -l (Join-Path $tempRoot "server.log") start
  if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed with exit code $LASTEXITCODE" }
  $serverStarted = $true
  & (Join-Path $PostgresBin "createdb.exe") -h 127.0.0.1 -p $port -U postgres relayops_test
  if ($LASTEXITCODE -ne 0) { throw "createdb failed with exit code $LASTEXITCODE" }
  foreach ($migration in @(
    "console\demo\orderbridge\domain\migrations\001_orderbridge.sql",
    "console\demo\orderbridge\domain\migrations\002_relayops_reconciliation.sql",
    "console\demo\opslens\approval\migrations\001_retry_approvals.sql",
    "console\demo\opslens\approval\migrations\002_approval_invariants.sql"
  )) {
    & (Join-Path $PostgresBin "psql.exe") -h 127.0.0.1 -p $port -U postgres -d relayops_test -v ON_ERROR_STOP=1 -f (Join-Path $workspace $migration)
    if ($LASTEXITCODE -ne 0) { throw "Migration failed: $migration" }
  }
  $env:DATABASE_URL = "postgres://postgres@127.0.0.1:$port/relayops_test"
  $testListener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $testListener.Start()
  $relayOpsPort = ([System.Net.IPEndPoint]$testListener.LocalEndpoint).Port
  $testListener.Stop()
  $env:RELAYOPS_TEST_PORT = [string]$relayOpsPort
  Remove-Item Env:RELAYOPS_BASE_URL -ErrorAction SilentlyContinue
  & (Join-Path $PostgresBin "psql.exe") -h 127.0.0.1 -p $port -U postgres -d relayops_test -v ON_ERROR_STOP=1 -f (Join-Path $workspace "console\demo\opslens\approval\tests\invariants.sql")
  if ($LASTEXITCODE -ne 0) { throw "OpsLens approval invariant checks failed with exit code $LASTEXITCODE" }
  Push-Location $appDir
  try {
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "RelayOps typecheck failed with exit code $LASTEXITCODE" }
    npm run test:persistence
    if ($LASTEXITCODE -ne 0) { throw "RelayOps persistence smoke failed with exit code $LASTEXITCODE" }
    & (Join-Path $PostgresBin "createdb.exe") -h 127.0.0.1 -p $port -U postgres relayops_e2e
    if ($LASTEXITCODE -ne 0) { throw "createdb for browser E2E failed with exit code $LASTEXITCODE" }
    foreach ($migration in @(
      "console\demo\orderbridge\domain\migrations\001_orderbridge.sql",
      "console\demo\orderbridge\domain\migrations\002_relayops_reconciliation.sql",
      "console\demo\opslens\approval\migrations\001_retry_approvals.sql",
      "console\demo\opslens\approval\migrations\002_approval_invariants.sql"
    )) {
      & (Join-Path $PostgresBin "psql.exe") -h 127.0.0.1 -p $port -U postgres -d relayops_e2e -v ON_ERROR_STOP=1 -f (Join-Path $workspace $migration)
      if ($LASTEXITCODE -ne 0) { throw "Browser E2E migration failed: $migration" }
    }
    $env:DATABASE_URL = "postgres://postgres@127.0.0.1:$port/relayops_e2e"
    npm run test:e2e
    if ($LASTEXITCODE -ne 0) { throw "RelayOps browser E2E failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
  Write-Output "PASS: RelayOps workflow and approval state survived a server restart on disposable PostgreSQL."
} finally {
  if ($null -eq $previousDatabaseUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue }
  else { $env:DATABASE_URL = $previousDatabaseUrl }
  if ($null -eq $previousRelayOpsTestPort) { Remove-Item Env:RELAYOPS_TEST_PORT -ErrorAction SilentlyContinue }
  else { $env:RELAYOPS_TEST_PORT = $previousRelayOpsTestPort }
  if ($null -eq $previousRelayOpsBaseUrl) { Remove-Item Env:RELAYOPS_BASE_URL -ErrorAction SilentlyContinue }
  else { $env:RELAYOPS_BASE_URL = $previousRelayOpsBaseUrl }
  if ($serverStarted) {
    & (Join-Path $PostgresBin "pg_ctl.exe") -D $tempRoot -m fast stop
    if ($LASTEXITCODE -ne 0) { throw "pg_ctl stop failed; leaving task-scoped cluster at $tempRoot" }
  }
  if (Test-Path -LiteralPath $tempRoot) {
    $resolvedTarget = (Resolve-Path -LiteralPath $tempRoot).Path
    $resolvedTemp = (Resolve-Path -LiteralPath $env:TEMP).Path
    if ($resolvedTarget.StartsWith($resolvedTemp, [System.StringComparison]::OrdinalIgnoreCase) -and (Split-Path $resolvedTarget -Leaf).StartsWith("relayops-pg-test-")) {
      Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
    } else { throw "Refusing to remove unexpected path: $resolvedTarget" }
  }
}
