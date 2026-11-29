# Rebuilds the dsh-android payload coherently from the CURRENT upstream checkout.
# This IS the update procedure (PLAN.md Q1): never mix payload halves across
# upstream versions — rebuild the whole chain or not at all.
#
# Steps: fresh worktree at HEAD -> copy built outputs -> stage manifests ->
# pack tarballs -> pnpm deploy -> peer/source hoisting -> androidize -> zip.
#
# Usage:
#   pwsh -File scripts\rebuild-payload.ps1
#   pwsh -File scripts\rebuild-payload.ps1 -Upstream E:\code\dsh-upstream-rc
#
# Point -Upstream at an ISOLATED worktree prepared by prep-upstream-worktree.ps1
# rather than at a checkout you are actively using: this script creates a
# worktree of it and mutates that worktree's manifests.
param(
  [string]$Upstream = $(if ($env:DSH_UPSTREAM) { $env:DSH_UPSTREAM } else { 'E:\code\deepseek-harness' })
)
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path $PSScriptRoot
$Asm = Join-Path $RepoRoot 'assembly'

# Native commands do NOT honour $ErrorActionPreference: a non-zero exit from
# python/pnpm/git must be checked explicitly or the script sails on and prints
# success over a half-built payload. That exact gap let a failed androidize run
# (fail-loud assertion) still produce a runtime.zip and "PAYLOAD REBUILD DONE".
# Every native invocation goes through this wrapper.
function Invoke-Native {
  param(
    [Parameter(Mandatory)][string]$What,
    [Parameter(Mandatory)][scriptblock]$Command
  )
  $saved = $ErrorActionPreference
  # Relaxed around noisy tools: PS5.1 promotes their stderr progress lines into
  # terminating errors under 'Stop'. Exit codes are checked instead.
  $ErrorActionPreference = 'Continue'
  try { & $Command } finally { $ErrorActionPreference = $saved }
  if ($LASTEXITCODE -ne 0) { throw "$What failed with exit code $LASTEXITCODE" }
}

Write-Host "== upstream state =="
Write-Host "   source: $Upstream"
if (-not (Test-Path $Upstream)) { throw "upstream checkout not found: $Upstream" }
Set-Location $Upstream
Invoke-Native 'git log' { git log --oneline -1 }
$status = git status --porcelain
if ($status) { Write-Host "NOTE: upstream dirty:"; $status | Select-Object -First 5 }
$env:DSH_UPSTREAM = $Upstream  # androidize_payload.py reads this for plugin discovery

Write-Host "== [1/7] fresh worktree at HEAD =="
$wt = Join-Path $Asm 'worktree'
git worktree remove $wt --force 2>$null
if (Test-Path $wt) { Remove-Item $wt -Recurse -Force }
# NOTE: no 2>&1 here — PS5.1 promotes git's stderr progress lines into
# terminating errors under $ErrorActionPreference='Stop'.
Invoke-Native 'git worktree add' { git worktree add --detach --quiet $wt HEAD }

Write-Host "== [2/7] copy build outputs (preserves mtimes) =="
$copied = 0
$targets = @()
foreach ($pkg in (Get-ChildItem "$Upstream\apps" -Directory)) { $targets += $pkg.FullName }
foreach ($group in (Get-ChildItem "$Upstream\packages" -Directory)) {
  foreach ($pkg in (Get-ChildItem $group.FullName -Directory)) { $targets += $pkg.FullName }
}
foreach ($vendor in (Get-ChildItem "$Upstream\vendor" -Directory)) {
  foreach ($pkg in (Get-ChildItem $vendor.FullName -Directory)) { $targets += $pkg.FullName }
}
foreach ($pkgDir in $targets) {
  $rel = $pkgDir.Substring("$Upstream\".Length)
  foreach ($artifact in 'lib', 'dist') {
    $src = Join-Path $pkgDir $artifact
    if (Test-Path $src) {
      $dst = Join-Path $wt "$rel\$artifact"
      New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
      robocopy $src $dst /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
      $copied++
    }
  }
}
# The native launcher entry ships separately from the main copy loop. Its
# parent moved between upstream versions
# (native/landlock-run/packages/entry -> native/system/packages/entry), so try
# each layout and copy the first that has built output.
$llCandidates = @(
  'native\landlock-run\packages\entry',
  'native\system\packages\entry'
)
$llCopied = $false
foreach ($llRel in $llCandidates) {
  $llEntry = Join-Path $Upstream $llRel
  if (Test-Path "$llEntry\lib") {
    robocopy $llEntry (Join-Path $wt $llRel) /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    Write-Host "   native entry: $llRel"
    $llCopied = $true
    break
  }
}
if (-not $llCopied) { Write-Host "   native entry: none found (optional; skipped)" }
Write-Host "copied $copied artifact trees"
if (-not (Test-Path "$wt\apps\cli\lib\bin.js")) { throw 'worktree missing apps/cli/lib/bin.js' }

Write-Host "== [3/7] stage manifests =="
Invoke-Native 'stage_worktree.py' {
  python (Join-Path $Asm 'stage_worktree.py') $wt ((Get-Content "$Upstream\package.json" -Raw | ConvertFrom-Json).version)
}

Write-Host "== [4/7] pack tarballs =="
Remove-Item (Join-Path $Asm 'tarballs') -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path (Join-Path $Asm 'tarballs') | Out-Null
Set-Location $wt
# The native launcher entry is packed when present under either known layout.
$packFilters = @('--filter', './vendor/**', '--filter', './packages/**', '--filter', './apps/**')
foreach ($llRel in $llCandidates) {
  if (Test-Path (Join-Path $wt "$llRel\package.json")) {
    $packFilters += @('--filter', ('./' + ($llRel -replace '\\', '/')))
    break
  }
}
# NOTE: apps/cli's 0.2.x `prepack` needs workspace node_modules that the
# staged worktree deliberately lacks; stage_worktree.py strips pack
# lifecycles from the staged manifests so this pack cannot fail on them.
# The tarballs are only the closure gate / smoke shape (make_consumer.py);
# the real payload comes from `pnpm deploy` below, which copies workspace
# packages without pack lifecycles.
Invoke-Native 'pnpm pack' {
  pnpm @packFilters --recursive pack --pack-destination (Join-Path $Asm 'tarballs') 2>&1 | Select-Object -Last 2
}
$count = (Get-ChildItem (Join-Path $Asm 'tarballs') -Filter *.tgz).Count
Write-Host "tarballs: $count"
if ($count -lt 200) { throw "unexpectedly few tarballs: $count" }

Write-Host "== [5/7] pnpm deploy =="
$payloadParent = Join-Path $Asm 'payload'
Remove-Item $payloadParent -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path (Join-Path $payloadParent 'dsh') | Out-Null
Set-Location $Upstream
Invoke-Native 'pnpm deploy' {
  pnpm --filter @deepseek-ai/dsh deploy --legacy --prod (Join-Path $payloadParent 'dsh') 2>&1 | Select-Object -Last 1
}
if (-not (Test-Path (Join-Path $payloadParent 'dsh\lib\bin.js'))) { throw 'deploy missing bin.js' }

Write-Host "== [6/7] complete peers + androidize =="
Invoke-Native 'complete_peers.py' {
  python (Join-Path $Asm 'complete_peers.py') (Join-Path $payloadParent 'dsh') $Upstream
}
# NOTE: pnpm 11 deploy leaves an isolated layout (junctions + node_modules/.pnpm).
# That layout is preserved: make_runtime_zip.py stores real files plus a
# links.txt manifest, and DshService recreates the symlinks after extraction.
# Do NOT materialize the junctions — flattening breaks per-consumer dependency
# versions (multi-version packages resolve through their .pnpm siblings).
# NOTE: the launcher manifest (payload/dsh/package.json) must KEEP the deployed
# @deepseek-ai/dsh manifest. 0.2.x roots the runtime resolution's installation-
# scope dependency walk at lib/bin.js -> ../package.json; a bare stub (the
# pre-0.2 shape) empties that closure and every port-plugin loader row fails
# at boot with ERR_MODULE_NOT_FOUND. androidize_payload.py marks it private.
# androidize is the patch gate: its fail-loud assertions MUST abort the build.
Invoke-Native 'androidize_payload.py' {
  python (Join-Path $Asm 'androidize_payload.py') (Join-Path $payloadParent 'dsh')
}

Write-Host "== [7/7] runtime.zip =="
Invoke-Native 'make_runtime_zip.py' {
  python (Join-Path $Asm 'make_runtime_zip.py') `
    (Join-Path $payloadParent 'dsh') `
    (Join-Path $RepoRoot 'assembly\assets\runtime.zip') `
    (Join-Path $RepoRoot 'patches\android.patch.yml=android.patch.yml') `
    (Join-Path $RepoRoot 'runtime\jniLibs\ca-cert.pem=ca-cert.pem')
}
Write-Host 'PAYLOAD REBUILD DONE'
