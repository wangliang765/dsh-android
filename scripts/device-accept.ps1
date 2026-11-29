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
# MainActivity only starts the runtime when an API key is present: with none
# stored it shows the key prompt and RETURNS before startRuntime(). A fresh
# install (or `pm clear`) therefore never boots headlessly. Pass one via the
# intent extra the activity already understands.
$key = if ($env:DSH_PROBE_API_KEY) { $env:DSH_PROBE_API_KEY } else { 'sk-probe-not-a-real-key' }
& $Adb shell am start -n dev.dsh.spike/.MainActivity --es api_key $key 2>&1 | Select-Object -First 1

Step 'wait for the runtime ready line (first run extracts ~1.4 GB)'
$ready = $false
for ($i = 0; $i -lt 80; $i++) {
  Start-Sleep -Seconds 5
  # The runtime's stdout is forwarded to logcat under the dsh-spike tag.
  $log = & $Adb logcat -d -s dsh-spike:* 2>&1 | Out-String
  if ($log -match 'READY http') {
    $ready = $true
    $readyLine = ($log -split "`n" | Select-String 'READY http' | Select-Object -Last 1)
    Write-Host "   $($readyLine -replace '.*dsh-spike: ', '')"
    break
  }
  $mb = (& $Adb shell "run-as dev.dsh.spike du -sm files/runtime 2>/dev/null" 2>&1 | Out-String).Trim()
  Write-Host "   ... ${i}: runtime=$mb"
}
if (-not $ready) {
  Write-Host '!! no ready line; recent runtime output:'
  & $Adb logcat -d -s dsh-spike:* 2>&1 | Select-Object -Last 40
  throw 'runtime did not reach its ready line'
}

Step 'node process + GUI over adb forward'
& $Adb shell ps -A 2>&1 | Select-String 'libnode_dsh' | ForEach-Object { Write-Host "   $_" }
& $Adb forward tcp:18080 tcp:3080 | Out-Null
# The GUI enforces its auth token for every request, including `/`. Re-read the
# URL from the CURRENT run's log rather than the captured loop output: a
# force-stop/restart mints a new token, and a stale one only shows up as a
# confusing 401 on the first path.
$logNow = & $Adb logcat -d -s dsh-spike:* 2>&1 | Out-String
$urlLine = ($logNow -split "`n" | Select-String 'dsh web: http' | Select-Object -Last 1).ToString()
$token = ''
if ($urlLine -match 'token=([\w\-]+)') { $token = $Matches[1] }
Write-Host "   token: $(if ($token) { $token.Substring(0, 8) + '…' } else { '(NOT FOUND)' })"
foreach ($path in '/', '/dsh-plugin-toggle/list') {
  try {
    $uri = if ($token) { "http://127.0.0.1:18080${path}?token=$token" } else { "http://127.0.0.1:18080$path" }
    $r = Invoke-WebRequest -Uri $uri -UseBasicParsing -TimeoutSec 25
    Write-Host ("   {0,-28} -> {1} ({2} bytes)" -f $path, $r.StatusCode, $r.Content.Length)
  } catch {
    Write-Host ("   {0,-28} -> FAILED: {1}" -f $path, ($_.Exception.Message -replace '\s+', ' '))
  }
}

Step 'Android Bridge (tool surface)'
& $Adb forward tcp:18081 tcp:3081 | Out-Null
foreach ($rt in '/health', '/app/list') {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:18081$rt" -Method POST -Body '{}' -ContentType 'application/json' -UseBasicParsing -TimeoutSec 25
    if ($rt -eq '/health') {
      Write-Host "   /health  -> $($r.StatusCode) $($r.Content)"
    } else {
      $j = $r.Content | ConvertFrom-Json
      Write-Host "   /app/list -> $($r.StatusCode) count=$($j.apps.Count)"
    }
  } catch {
    Write-Host "   $rt -> FAILED: $($_.Exception.Message)"
  }
}

Step 'plugin + patch state inside the deployed payload'
# These are the checks that catch the three rc.2 regressions this round fixed.
$checks = @{
  'koffi stub is the ABI-sized generation' = "grep -c structSize files/runtime/node_modules/koffi/index.js"
  'vision-bridge uses settings.register (not the removed helper)' = "grep -c installSettingsSection files/runtime/node_modules/@dsh-external/dsh-vision-bridge/index.js"
  'directory-picker is pinned to browse' = "grep -c 'directory-picker-browse' files/.dsh/profiles/web/cordis.patch.yml"
  # 0.2.x moved shipped preset compositions into the web-app bundle's
  # presets/*.patch.yml (the dsh-agent-presets package is gone).
  'terminal row disabled in presets' = "grep -rc 'android: pty allocation\|android: node-pty' files/runtime/node_modules/@deepseek-ai/dsh-web-app/presets"
  'launcher manifest keeps its dependency closure (0.2.x BFS root)' = "grep -c '@dsh-external/dsh-plugin-toggle' files/runtime/package.json"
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
