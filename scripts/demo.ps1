# Interview-day demo: run CodeSync on this laptop and publish it on a temporary public
# HTTPS link (Cloudflare quick tunnel, no account needed).
#
#   powershell -ExecutionPolicy Bypass -File scripts\demo.ps1          # start stack + tunnel
#   powershell -ExecutionPolicy Bypass -File scripts\demo.ps1 -Stop    # stop the tunnel
#
# Only Nginx (http://localhost:80) is published: the app, /api and /sync. Grafana, the
# database and the internal routes stay private. The link changes on every start.
# Keep the laptop plugged in and awake while the link is in use.
param([switch]$Stop, [switch]$NoObservability)

# Not "Stop": Windows PowerShell 5.1 turns any stderr line of a native command (docker
# prints warnings there) into a terminating error. Exit codes are checked instead.
$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$LogDir = Join-Path $Root "benchmarks\results\logs"
New-Item -ItemType Directory -Force $LogDir | Out-Null
$TunnelLog = Join-Path $LogDir "demo-tunnel.log"
$PidFile = Join-Path $LogDir "demo-tunnel.pid"

$cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cf) { $cf = "C:\Program Files (x86)\cloudflared\cloudflared.exe" }
if (-not (Test-Path $cf)) { throw "cloudflared not found: winget install --id Cloudflare.cloudflared" }

function Stop-Tunnel {
  if (Test-Path $PidFile) {
    $old = Get-Content $PidFile
    Stop-Process -Id $old -Force -ErrorAction SilentlyContinue
    Remove-Item $PidFile -Force
    Write-Host "Tunnel stopped."
  }
}

if ($Stop) { Stop-Tunnel; exit 0 }

Write-Host "1/3 Docker..."
docker info 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Docker Desktop is not running. Start it, wait for 'Engine running', and run this again." }

Write-Host "2/3 Starting the CodeSync stack (waits until every service is healthy)..."
$files = @("-f", "infra/docker/docker-compose.prod.yml")
if (-not $NoObservability) { $files += @("-f", "infra/docker/docker-compose.observability.yml") }
docker compose -p codesync @files --env-file .env up -d --wait --wait-timeout 600
if ($LASTEXITCODE -ne 0) { throw "The stack did not become healthy. See: docker compose -p codesync ps" }
$code = (Invoke-WebRequest -UseBasicParsing http://localhost/nginx-health -TimeoutSec 10).StatusCode
if ($code -ne 200) { throw "http://localhost is not answering ($code)" }

Write-Host "3/3 Opening the public tunnel..."
Stop-Tunnel
Remove-Item $TunnelLog -ErrorAction SilentlyContinue
$p = Start-Process -FilePath $cf -ArgumentList @("tunnel", "--no-autoupdate", "--url", "http://localhost:80", "--logfile", $TunnelLog) `
  -WindowStyle Hidden -PassThru
$p.Id | Set-Content $PidFile

$url = $null
for ($i = 0; $i -lt 60 -and -not $url; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Path $TunnelLog) {
    $m = Select-String -Path $TunnelLog -Pattern "https://[a-z0-9-]+\.trycloudflare\.com" | Select-Object -First 1
    if ($m) { $url = $m.Matches[0].Value }
  }
}
if (-not $url) { Stop-Tunnel; throw "No tunnel URL after 60 s; see $TunnelLog" }

# The new hostname can take a few seconds to resolve worldwide.
$ok = $false
for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
  try { $ok = (Invoke-WebRequest -UseBasicParsing "$url/nginx-health" -TimeoutSec 10).StatusCode -eq 200 } catch { Start-Sleep -Seconds 2 }
}

Write-Host ""
Write-Host "CodeSync is live at:  $url" -ForegroundColor Green
if (-not $ok) { Write-Host "(not reachable yet from here; give it a minute)" -ForegroundColor Yellow }
Write-Host "Stop it later with:   powershell -ExecutionPolicy Bypass -File scripts\demo.ps1 -Stop"
