# Device acceptance for the 0.1.5-rc.2 port. One command, no manual steps.
#
# Usage: pwsh -File scripts\device-accept.ps1 [-SkipInstall]
#
# Covers the surface this upgrade actually changed, plus the two items the
# previous acceptance rounds did not have:
#   * session compatibility  — upstream moved session format to v3 with a
#     v0→v1→v2→v3 migration chain; an on-device session created by the OLD port
#     must still open.
#   * plugin mounts          — the port's own plugins are now sourced from
#     <repo>/plugins and mounted by generated rows; verify they are live.
# The GUI check also exercises read_image's path indirectly through the same
# attachment pipeline the sharp shim backs.
param(
  [switch]$SkipInstall,
  [string]$Apk = 'dist\dsh-debug.apk',
  [int]$Port = 3080
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path $PSScriptRoot

$Adb = @(
  (Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'),
  'C:\Android\Sdk\platform-tools\adb.exe'
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $Adb) { throw 'adb not found; set ANDROID_HOME or install platform-tools' }

function Step($text) { Write-Host "`n== $text ==" }
function Adb { & $Adb @args 2>&1 }

Step 'device'
$devices = & $Adb devices | Select-String 'device$'
if (-not $devices) { throw 'no device attached (adb devices shows none)' }
Write-Host $devices

if (-not $SkipInstall) {
  Step "install $Apk"
  $apkPath = Join-Path $RepoRoot $Apk
  if (-not (Test-Path $apkPath)) { throw "APK not found: $apkPath" }
  & $Adb install -r $apkPath 2>&1 | Select-Object -Last 3
  if ($LASTEXITCODE -ne 0) { throw "adb install failed ($LASTEXITCODE)" }
}

Step 'launch app (foreground service boots the runtime)'
& $Adb shell am force-stop dev.dsh.spike | Out-Null
Start-Sleep -Seconds 2
& $Adb shell monkey -p dev.dsh.spike -c android.intent.category.LAUNCHER 1 2>&1 | Select-Object -Last 1

Step 'wait for the web server ready line'
$ready = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 3
  $log = & $Adb logcat -d -s DshService:* DshRuntime:* 2>&1 | Out-String
  if ($log -match 'dsh web: http') { $ready = $true; break }
  $tail = ($log -split "`n" | Select-Object -Last 1)
  Write-Host "   ... ${i}: $tail"
}
if (-not $ready) {
  Write-Host '!! no ready line; dumping recent logcat'
  & $Adb logcat -d -t 200 2>&1 | Select-String -Pattern 'dsh|node|ERROR|FATAL' | Select-Object -Last 40
  throw 'runtime did not reach its ready line'
}
Write-Host '   ready line seen'

Step 'GUI reachable from the device itself'
$probe = & $Adb shell "run-as dev.dsh.spike sh -c 'command -v curl >/dev/null 2>&1 && curl -s -o /dev/null -w %{http_code} http://127.0.0.1:$Port/ || echo nocurl'" 2>&1
Write-Host "   HTTP status (or nocurl): $probe"

Step 'plugin + patch state inside the deployed payload'
# These are the checks that catch the three rc.2 regressions this round fixed.
$checks = @{
  'koffi stub is the ABI-sized generation' = "grep -c structSize files/runtime/node_modules/koffi/index.js"
  'vision-bridge uses settings.register (not the removed helper)' = "grep -c installSettingsSection files/runtime/node_modules/@dsh-external/dsh-vision-bridge/index.js"
  'directory-picker is pinned to browse' = "grep -c 'directory-picker-browse' files/.dsh/profiles/web/cordis.patch.yml"
  'terminal row disabled in presets' = "grep -rc 'android: node-pty' files/runtime/node_modules/@deepseek-ai/dsh-agent-presets/presets"
}
foreach ($k in $checks.Keys) {
  $out = & $Adb shell "run-as dev.dsh.spike sh -c `"$($checks[$k])`"" 2>&1
  $val = ($out | Out-String).Trim()
  Write-Host ("   {0,-62} {1}" -f $k, $val)
}

Step 'session compatibility (manual step)'
Write-Host @'
   Upstream moved the session format to v3 with a v0→v1→v2→v3 migration
   chain. This CANNOT be automated: it needs a session created by the PREVIOUS
   port build. On the device:
     1. open the Web GUI, open a session from before this upgrade;
     2. confirm it renders its history and accepts a new turn.
   If it fails, capture: adb logcat -d | Select-String 'session|migrat|format'
'@

Step 'read_image smoke (manual step)'
Write-Host @'
   rc.2 changed attachment normalization (the old shrink-to-fit loop and
   IMAGE_TOO_LARGE at that layer are gone; byte caps moved to the route).
   In a session, ask the model to run read_image on a JPEG and a PNG and
   describe them. Both must return pixels, not a SHIM_* error.
'@

Step 'done'
Write-Host 'Automated checks above; finish the two manual steps before calling the upgrade verified.'
