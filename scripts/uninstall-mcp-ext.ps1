# Restores original Image-Line MCPTools.pyc in FL Studio 2026.
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', "`"$PSCommandPath`""
  ) -Wait
  exit $LASTEXITCODE
}

$mcpDir = 'C:\Program Files\Image-Line\FL Studio 2026\System\Tools\MCP'
$flPyDir = 'C:\Program Files\Image-Line\FL Studio 2026\Shared\Python'
$targetPyc = Join-Path $mcpDir 'MCPTools.pyc'
$origPyc = Join-Path $mcpDir 'MCPTools_orig.pyc'
$backupPyc = Join-Path $env:LOCALAPPDATA 'flai\backups\MCPTools.pyc.orig'

foreach ($pyd in @((Join-Path $mcpDir '_flai_native.pyd'), (Join-Path $flPyDir '_flai_native.pyd'))) {
  if (Test-Path $pyd) {
    Remove-Item -Path $pyd -Force
    Write-Host "Removed $pyd"
  }
}

if (Test-Path $origPyc) {
  Copy-Item -Path $origPyc -Destination $targetPyc -Force
  Remove-Item -Path $origPyc -Force
  Write-Host "Restored original MCPTools.pyc from $origPyc"
} elseif (Test-Path $backupPyc) {
  Copy-Item -Path $backupPyc -Destination $targetPyc -Force
  Write-Host "Restored original MCPTools.pyc from $backupPyc"
} else {
  throw "No original backup found at $origPyc or $backupPyc"
}
