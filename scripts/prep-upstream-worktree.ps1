# Prepares a clean, fully-built upstream checkout at a target ref, in an
# ISOLATED worktree so the user's main fork checkout (which may be serving a
# live DSH instance) is never disturbed.
#
# Usage: pwsh -File scripts\prep-upstream-worktree.ps1 -Ref dsh-v0.1.5-rc.2
param(
  [string]$Ref = 'dsh-v0.1.5-rc.2',
  [string]$SourceRepo = 'E:\code\deepseek-harness',
  [string]$Target = 'E:\code\dsh-upstream-rc'
)
$ErrorActionPreference = 'Stop'

Write-Host "== target ref =="
git -C $SourceRepo rev-parse --verify "$Ref^{commit}"
if ($LASTEXITCODE -ne 0) { throw "ref not found in $SourceRepo : $Ref" }

Write-Host "== [1/4] create isolated worktree at $Target =="
if (Test-Path $Target) {
  Write-Host "   removing existing $Target"
  git -C $SourceRepo worktree remove $Target --force 2>$null
  if (Test-Path $Target) { Remove-Item $Target -Recurse -Force }
}
git -C $SourceRepo worktree add --detach $Target $Ref
if ($LASTEXITCODE -ne 0) { throw 'worktree add failed' }

Write-Host "== [2/4] pnpm install (shared store: fast, hardlinked) =="
Push-Location $Target
try {
  # PS5.1 + Stop turns pnpm's stderr progress into terminating errors.
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  pnpm install 2>&1 | Select-Object -Last 15
  $installExit = $LASTEXITCODE
  $ErrorActionPreference = $saved
  if ($installExit -ne 0) { throw "pnpm install failed ($installExit)" }

  Write-Host "== [3/4] build host libs =="
  $ErrorActionPreference = 'Continue'
  pnpm run build:lib:host 2>&1 | Select-Object -Last 20
  $hostExit = $LASTEXITCODE
  $ErrorActionPreference = $saved
  if ($hostExit -ne 0) { throw "build:lib:host failed ($hostExit)" }

  Write-Host "== [4/4] build client libs + web dist =="
  $ErrorActionPreference = 'Continue'
  pnpm run build:lib:client 2>&1 | Select-Object -Last 15
  $clientExit = $LASTEXITCODE
  pnpm run build:web 2>&1 | Select-Object -Last 15
  $webExit = $LASTEXITCODE
  $ErrorActionPreference = $saved
  if ($clientExit -ne 0) { throw "build:lib:client failed ($clientExit)" }
  if ($webExit -ne 0) { throw "build:web failed ($webExit)" }
} finally {
  Pop-Location
}

Write-Host "== verify critical build outputs =="
$must = @(
  'apps\cli\lib\bin.js',
  'packages\attachment\attachment-local\lib\index.js',
  'packages\fs\fs-local\lib\index.js',
  'packages\session\session-persistence-jsonl\lib\index.js',
  'packages\shell\bash-local\lib\index.js',
  # 0.2.x preset layout: shipped preset compositions moved from
  # packages/preset/agent-presets/presets/*.cordis.yml to bundle patch files
  # inside the web-app bundle; the preset packages are code-only now.
  'packages\bundle\web-app\presets\minimal.patch.yml',
  'packages\preset\agent-preset\lib\index.js',
  'packages\preset\agent-preset-registry\lib\index.js'
)
$missing = @()
foreach ($m in $must) {
  if (Test-Path (Join-Path $Target $m)) { Write-Host "   OK   $m" }
  else { Write-Host "   MISS $m"; $missing += $m }
}
if ($missing.Count) { throw "critical build outputs missing: $($missing -join ', ')" }
Write-Host "PREP DONE -> $Target"
