# Build standalone Verbatim PC Desktop Launcher (.exe + custom icon)
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$Python = if (Test-Path "G:\ocfinal\.venv\Scripts\python.exe") { "G:\ocfinal\.venv\Scripts\python.exe" } else { "python" }
$PyInstaller = if (Test-Path "G:\ocfinal\.venv\Scripts\pyinstaller.exe") { "G:\ocfinal\.venv\Scripts\pyinstaller.exe" } else { "pyinstaller" }

Write-Host "1/3 Generating multi-size Verbatim icon..."
& $Python "$PSScriptRoot\make_icon.py"

Write-Host "2/3 Building Verbatim desktop launcher via PyInstaller..."
& $PyInstaller --noconfirm --clean "$PSScriptRoot\Verbatim.spec"

Write-Host "3/3 Desktop bundle ready at: $RepoRoot\dist\Verbatim\Verbatim.exe"
