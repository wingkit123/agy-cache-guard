$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:CACHE_GUARD_REPO) { $env:CACHE_GUARD_REPO } else { "https://github.com/wingkit123/agy-cache-guard.git" }
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\cache-guard"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "Node.js >= 20 is required but 'node' was not found in PATH."
}

$nodeMajor = [int]((node -p "process.versions.node.split('.')[0]") | Out-String).Trim()
if ($nodeMajor -lt 20) {
    throw "Node.js >= 20 is required (found v$nodeMajor)."
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw "Git is required for install.ps1."
}

$parentDir = Split-Path -Parent $TargetDir
if (-not (Test-Path $parentDir)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

if (Test-Path (Join-Path $TargetDir ".git")) {
    Write-Host "Updating existing cache-guard installation..."
    git -C $TargetDir pull --ff-only
} elseif (Test-Path $TargetDir) {
    throw "Target directory already exists and is not a git repo: $TargetDir"
} else {
    Write-Host "Cloning cache-guard into $TargetDir..."
    git clone --depth 1 $RepoUrl $TargetDir
}

Push-Location $TargetDir
try {
    $selectedMode = if ($env:CACHE_GUARD_MODE) { $env:CACHE_GUARD_MODE.Trim().ToLower() } else { "" }
    if (-not $selectedMode -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
        Write-Host ""
        Write-Host "Select efficiency mode:"
        Write-Host "  1) balanced (default) - gentle thresholds for general use"
        Write-Host "  2) ultra              - tighter thresholds for max cache & token efficiency"
        $choice = (Read-Host "Choice [1/2] (Enter for balanced)").Trim().ToLower()
        if ($choice -eq "2" -or $choice -eq "ultra") {
            $selectedMode = "ultra"
        } elseif ($choice -eq "1" -or $choice -eq "balanced") {
            $selectedMode = "balanced"
        }
    }
    if ($selectedMode -in @("balanced", "ultra")) {
        node (Join-Path $TargetDir "scripts\mode.mjs") $selectedMode
    }
    node tests/guard.test.mjs
} finally {
    Pop-Location
}

Write-Host "cache-guard installed successfully. Open a new Antigravity session to activate hooks."
Write-Host "Switch mode anytime: node `"$TargetDir\scripts\mode.mjs`" ultra|balanced"
