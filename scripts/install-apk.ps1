# Installs an APK on ONE device, retrying while the device waits for the user.
#
# Usage: pwsh -File scripts\install-apk.ps1 -Serial <adb serial> [-Apk dist\dsh-debug.apk] [-Attempts 8]
#
# Why a retry loop: HyperOS/MIUI answers every `adb install` with an on-device
# "USB安装提示" dialog that rejects itself after ~10 seconds, and adb then reports
# INSTALL_FAILED_USER_RESTRICTED — indistinguishable from USB install being off.
# Re-issuing the install re-raises the dialog, so the user only has to catch one.
# Any other failure (signature mismatch, storage, bad APK) is final and throws.
# The serial is mandatory: with a phone and an emulator attached, a bare
# `adb install` can land on the wrong one.
param(
  [Parameter(Mandatory = $true)][string]$Serial,
  [string]$Apk = 'dist\dsh-debug.apk',
  [int]$Attempts = 8
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path $PSScriptRoot

$Adb = @(
  (Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'),
  'C:\Android\Sdk\platform-tools\adb.exe'
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $Adb) { throw 'adb not found; set ANDROID_HOME or install platform-tools' }

$apkPath = Join-Path $RepoRoot $Apk
if (-not (Test-Path $apkPath)) { throw "APK not found: $apkPath" }

$state = (& $Adb -s $Serial get-state 2>&1 | Out-String).Trim()
if ($state -ne 'device') { throw "device $Serial is not ready (state: $state)" }

$size = [math]::Round((Get-Item $apkPath).Length / 1MB)
Write-Host "installing $apkPath ($size MB) on $Serial, up to $Attempts attempts"
Write-Host '  -> watch the device: tap 继续安装 / Install on the "USB安装提示" dialog within 10 s'

for ($i = 1; $i -le $Attempts; $i++) {
  $out = (& $Adb -s $Serial install -r $apkPath 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -eq 0 -and $out -match 'Success') {
    Write-Host "installed on attempt $i"
    exit 0
  }
  if ($out -notmatch 'INSTALL_FAILED_USER_RESTRICTED') {
    throw "adb install failed on attempt ${i}: $($out -replace '\s+', ' ')"
  }
  Write-Host "  attempt $i of ${Attempts}: the device dialog was not confirmed in time"
}
throw "not installed after $Attempts attempts; enable USB install in developer options and retry"
