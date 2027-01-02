param([switch]$SkipDesktopBuild)
# Build Windows Setup Installer (VerbatimSetup.exe) via Inno Setup 6
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$ExePath = Join-Path $RepoRoot "dist\Verbatim\Verbatim.exe"
if (-not $SkipDesktopBuild -or -not (Test-Path $ExePath)) {
    Write-Host "Building standalone Verbatim desktop bundle via build_desktop.ps1..."
    & powershell -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\build_desktop.ps1"
}

$IsccCandidates = @(
    (Get-Command "ISCC.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
    "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
    "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
    "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
) | Where-Object { $_ -and (Test-Path $_) }

$Iscc = $IsccCandidates | Select-Object -First 1
if (-not $Iscc) {
    Write-Warning "Inno Setup 6 (ISCC.exe) is not installed on this PC."
    exit 1
}

Write-Host "Compiling Windows installer via $Iscc..."
& $Iscc "$PSScriptRoot\installer.iss"
Write-Host "Installer ready at: $RepoRoot\dist\VerbatimSetup.exe"
