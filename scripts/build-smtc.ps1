#requires -Version 5.1
<#
.SYNOPSIS
  Builds the LyricStage SMTC native bridge (native\SmtcBridge) as a self-contained
  single-file Windows executable: native\SmtcBridge\bin\SmtcBridge.exe

.DESCRIPTION
  Requirements:
    - .NET 10 SDK (dotnet on PATH or in %ProgramFiles%\dotnet)
    - Windows 10 2004 (build 19041)+ / Windows 11 to RUN the exe (Windows.Media.Control)
  The exe is self-contained: end users do NOT need .NET installed.

  The first restore downloads the .NET runtime pack + Windows SDK projection from
  NuGet (~50 MB). If a local package cache folder exists at
  native\SmtcBridge\.cache it is tried first, so rebuilds can work offline.
  See docs/PLAYER_ADAPTERS.md ("构建原生桥") for the manual download workaround
  when NuGet is slow or flaky.

.EXAMPLE
  npm run build:smtc
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-smtc.ps1 -SkipSmokeTest
#>
[CmdletBinding()]
param(
  [switch]$SkipRestore,
  [switch]$SkipSmokeTest,
  [string]$Configuration = 'Release',
  [string]$Runtime = 'win-x64',
  [string]$OutputDir = '',
  [string]$CacheDir = ''
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $scriptDir
$bridgeDir = Join-Path $root 'native\SmtcBridge'
$proj = Join-Path $bridgeDir 'SmtcBridge.csproj'
if (-not $OutputDir) { $OutputDir = Join-Path $bridgeDir 'bin' }
if (-not $CacheDir) { $CacheDir = Join-Path $bridgeDir '.cache' }

if (-not (Test-Path -LiteralPath $proj)) {
  throw "Project file not found: $proj"
}

# --- locate dotnet -----------------------------------------------------------
$dotnet = $null
$cmd = Get-Command dotnet -ErrorAction SilentlyContinue
if ($cmd) { $dotnet = $cmd.Source }
if (-not $dotnet) {
  $candidate = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
  if (Test-Path -LiteralPath $candidate) { $dotnet = $candidate }
}
if (-not $dotnet) {
  throw 'dotnet SDK 10 was not found. Install the .NET 10 SDK from https://dotnet.microsoft.com/download and run this script again.'
}

$sdkLines = & $dotnet --list-sdks 2>$null
$hasNet10 = $false
foreach ($line in $sdkLines) {
  if ($line -match '^10\.') { $hasNet10 = $true }
}
if (-not $hasNet10) {
  Write-Warning 'No .NET 10 SDK was detected. The project targets net10.0-windows10.0.19041.0 and may fail to build with older SDKs.'
}

Write-Host ''
Write-Host '== LyricStage SMTC Bridge build =='
Write-Host "dotnet : $dotnet"
Write-Host "project: $proj"
Write-Host "output : $OutputDir"
Write-Host ''

# --- restore -----------------------------------------------------------------
if (-not $SkipRestore) {
  $restoreArgs = @('restore', $proj, '-r', $Runtime, '--nologo', '-v', 'minimal')
  if (Test-Path -LiteralPath $CacheDir) {
    Write-Host "[1/3] Restoring NuGet packages (offline cache first: $CacheDir) ..."
    & $dotnet @restoreArgs --source $CacheDir
    if ($LASTEXITCODE -ne 0) {
      Write-Host 'Offline cache did not satisfy all packages; retrying with nuget.org (this downloads the runtime pack, ~50 MB) ...'
      & $dotnet @restoreArgs --source $CacheDir --source 'https://api.nuget.org/v3/index.json'
      if ($LASTEXITCODE -ne 0) {
        throw 'dotnet restore failed. Check your network / NuGet access. See docs\PLAYER_ADAPTERS.md for the manual runtime-pack workaround.'
      }
    }
  } else {
    Write-Host '[1/3] Restoring NuGet packages from nuget.org (this downloads the runtime pack, ~50 MB) ...'
    & $dotnet @restoreArgs --source 'https://api.nuget.org/v3/index.json'
    if ($LASTEXITCODE -ne 0) {
      throw 'dotnet restore failed. Check your network / NuGet access. See docs\PLAYER_ADAPTERS.md for the manual runtime-pack workaround.'
    }
  }
} else {
  Write-Host '[1/3] Skipping restore (-SkipRestore).'
}

# --- publish -----------------------------------------------------------------
# Publish into a staging folder first. The final exe may be locked by a running
# LyricStage server (it spawns SmtcBridge.exe), so replacing it needs a fallback:
# rename the in-use exe, then move the fresh build into place. The running process
# keeps using the renamed image; the next spawn (restart/next launch) gets the new exe.
Write-Host '[2/3] Publishing self-contained single-file exe ...'
$stageDir = Join-Path $OutputDir '.staging'
if (Test-Path -LiteralPath $stageDir) {
  Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
}
$publishArgs = @(
  'publish', $proj,
  '-c', $Configuration,
  '-r', $Runtime,
  '--self-contained', 'true',
  '--no-restore',
  '-p:PublishSingleFile=true',
  '-p:IncludeNativeLibrariesForSelfExtract=true',
  '-p:EnableCompressionInSingleFile=true',
  '-p:DebugType=None',
  '-p:DebugSymbols=false',
  '-p:PublishReadyToRun=false',
  '-o', $stageDir,
  '--nologo', '-v', 'minimal'
)
& $dotnet @publishArgs
if ($LASTEXITCODE -ne 0) {
  throw 'dotnet publish failed.'
}

$builtExe = Join-Path $stageDir 'SmtcBridge.exe'
if (-not (Test-Path -LiteralPath $builtExe)) {
  throw "Build finished but the exe was not found: $builtExe"
}

$exe = Join-Path $OutputDir 'SmtcBridge.exe'
$replaced = $false
$oldExe = $null
try {
  Copy-Item -LiteralPath $builtExe -Destination $exe -Force -ErrorAction Stop
  $replaced = $true
} catch {
  # Most likely LyricStage (or a standalone SmtcBridge.exe) is currently running.
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $oldExe = Join-Path $OutputDir ("SmtcBridge.exe.old-$stamp")
  try {
    if (Test-Path -LiteralPath $exe) {
      Move-Item -LiteralPath $exe -Destination $oldExe -Force -ErrorAction Stop
    }
    Copy-Item -LiteralPath $builtExe -Destination $exe -Force -ErrorAction Stop
    $replaced = $true
    Write-Host "      note: the previous exe was in use; it was renamed to $oldExe"
    Write-Host '            The running LyricStage keeps using the old image until it restarts; the next spawn uses the new exe.'
    Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue
  } catch {
    Write-Warning "Cannot replace the exe (is LyricStage running and using it?). Fresh build kept at: $builtExe"
    Write-Warning 'Stop LyricStage / SmtcBridge.exe and run this script again, or copy the fresh exe over the target manually.'
    throw "Failed to replace $exe : $($_.Exception.Message)"
  }
}
if (Test-Path -LiteralPath $stageDir) {
  Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
}

$sizeMb = [math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 1)
Write-Host "      built: $exe ($sizeMb MB, self-contained single file)"

# --- smoke test --------------------------------------------------------------
if (-not $SkipSmokeTest) {
  Write-Host '[3/3] Smoke test: SmtcBridge.exe --once ...'
  # Do not use `& $exe ... 2>$null` here: the bridge legitimately logs to stderr, and
  # Windows PowerShell 5.1 turns redirected native stderr into error records that would
  # abort the script under $ErrorActionPreference = 'Stop'. Use Start-Process with files.
  $smokeOut = Join-Path ([System.IO.Path]::GetTempPath()) ("smtc-smoke-" + [guid]::NewGuid().ToString('N') + ".out")
  $smokeErr = Join-Path ([System.IO.Path]::GetTempPath()) ("smtc-smoke-" + [guid]::NewGuid().ToString('N') + ".err")
  $smokeProc = Start-Process -FilePath $exe -ArgumentList '--once' -WorkingDirectory $OutputDir -NoNewWindow -PassThru -RedirectStandardOutput $smokeOut -RedirectStandardError $smokeErr
  # Windows PowerShell 5.1 only exposes ExitCode if the process handle was cached before exit.
  $null = $smokeProc.Handle
  if (-not $smokeProc.WaitForExit(30000)) {
    try { $smokeProc.Kill() } catch { }
    Remove-Item -LiteralPath $smokeOut, $smokeErr -Force -ErrorAction SilentlyContinue
    throw 'Smoke test failed: --once did not exit within 30s'
  }
  try { $smokeProc.Refresh() } catch { }
  $smokeCode = $smokeProc.ExitCode
  $raw = ''
  $smokeStderr = ''
  try { $raw = Get-Content -LiteralPath $smokeOut -Raw -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
  try { $smokeStderr = Get-Content -LiteralPath $smokeErr -Raw -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
  Remove-Item -LiteralPath $smokeOut, $smokeErr -Force -ErrorAction SilentlyContinue
  if ($null -ne $smokeCode -and $smokeCode -ne 0) {
    throw "Smoke test failed: --once exited with code $smokeCode. stderr: $smokeStderr"
  }
  try {
    $json = $raw | ConvertFrom-Json
  } catch {
    throw "Smoke test failed: --once did not return valid JSON. Output: $raw stderr: $smokeStderr"
  }
  if ($json.type -ne 'snapshot') {
    throw "Smoke test failed: unexpected JSON type '$($json.type)'"
  }
  $sessionCount = @($json.sessions).Count
  $windowCount = @($json.windows).Count
  $memoryText = 'not-reported'
  if ($null -ne $json.neteaseMemory) {
    $memoryText = "available=$($json.neteaseMemory.available), reason=$($json.neteaseMemory.reason)"
  }
  Write-Host "      OK: type=snapshot, sessions=$sessionCount, windows=$windowCount, neteaseMemory=($memoryText)"
} else {
  Write-Host '[3/3] Skipping smoke test (-SkipSmokeTest).'
}

Write-Host ''
Write-Host 'Done. Node uses this path by default:'
Write-Host "  $exe"
Write-Host ''
