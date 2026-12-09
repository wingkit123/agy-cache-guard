$ErrorActionPreference = "Stop"

$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\cache-guard"

Write-Host "[1/3] Running tests in $SourceDir ..."
Push-Location $SourceDir
try {
    node tests/guard.test.mjs
    if ($LASTEXITCODE -ne 0) {
        throw "Tests failed (exit code $LASTEXITCODE). Aborting sync."
    }
} finally {
    Pop-Location
}

Write-Host "[2/3] Syncing plugin files to $TargetDir ..."
if (-not (Test-Path $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$FilesToCopy = @(
    "plugin.json",
    "hooks.json",
    "README.md",
    "README.zh-CN.md",
    "LICENSE",
    "install.ps1",
    "install.sh"
)
$DirsToCopy = @(
    "scripts",
    "skills",
    "assets",
    "tests"
)

foreach ($f in $FilesToCopy) {
    $srcFile = Join-Path $SourceDir $f
    if (Test-Path $srcFile) {
        Copy-Item -Path $srcFile -Destination (Join-Path $TargetDir $f) -Force
    }
}

foreach ($d in $DirsToCopy) {
    $srcSub = Join-Path $SourceDir $d
    $dstSub = Join-Path $TargetDir $d
    if (Test-Path $srcSub) {
        if (Test-Path $dstSub) {
            Remove-Item -Path $dstSub -Recurse -Force
        }
        Copy-Item -Path $srcSub -Destination $dstSub -Recurse -Force
    }
}

Write-Host "[3/3] Verifying synced runtime plugin..."
Push-Location $TargetDir
try {
    node tests/guard.test.mjs
    if ($LASTEXITCODE -ne 0) {
        throw "Runtime verification failed (exit code $LASTEXITCODE)."
    }
} finally {
    Pop-Location
}

Write-Host "Sync complete. User config in ~/.gemini/antigravity/plugin_data/cache-guard/config.json was preserved."
