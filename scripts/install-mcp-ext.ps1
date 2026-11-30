# Installs FLAI's extended MCPTools.pyc into FL Studio 2026 (with original backup).
# Auto-elevates via Windows UAC if not already running as Administrator.
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Host 'Requesting Administrator permission (UAC) to install FLAI MCPTools extension...'
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', "`"$PSCommandPath`""
  ) -Wait
  exit $LASTEXITCODE
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$extSource = Join-Path $repoRoot 'fl-mcp-ext\MCPTools_ext.py'
$extPyc = Join-Path $repoRoot 'fl-mcp-ext\MCPTools.pyc'
$extPyd = Join-Path $repoRoot 'fl-mcp-ext\_flai_native.pyd'
$flPyDir = 'C:\Program Files\Image-Line\FL Studio 2026\Shared\Python'
$flPython = Join-Path $flPyDir 'python.exe'
$mcpDir = 'C:\Program Files\Image-Line\FL Studio 2026\System\Tools\MCP'
$targetPyc = Join-Path $mcpDir 'MCPTools.pyc'
$targetMcpPyd = Join-Path $mcpDir '_flai_native.pyd'
$targetSharedPyd = Join-Path $flPyDir '_flai_native.pyd'
$origPyc = Join-Path $mcpDir 'MCPTools_orig.pyc'
$backupDir = Join-Path $env:LOCALAPPDATA 'flai\backups'
$backupPyc = Join-Path $backupDir 'MCPTools.pyc.orig'

if (-not (Test-Path $flPython)) {
  throw "FL Studio Python not found: $flPython"
}
if (-not (Test-Path $targetPyc)) {
  throw "FL Studio MCPTools.pyc not found: $targetPyc"
}
if (-not (Test-Path $extSource)) {
  throw "Extension source not found: $extSource"
}

New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

# Keep original clean Image-Line MCPTools.pyc intact on repeated installs.
if (-not (Test-Path $origPyc)) {
  Copy-Item -Path $targetPyc -Destination $origPyc -Force
  Write-Host "Backed up original to $origPyc"
}
if (-not (Test-Path $backupPyc)) {
  Copy-Item -Path $origPyc -Destination $backupPyc -Force
  Write-Host "Backed up original to $backupPyc"
}

& $flPython -c "import py_compile; py_compile.compile(r'$extSource', cfile=r'$extPyc', doraise=True)"
if ($LASTEXITCODE -ne 0) {
  throw "Failed to compile $extSource"
}

Copy-Item -Path $extPyc -Destination $targetPyc -Force
if (Test-Path $extPyd) {
  Copy-Item -Path $extPyd -Destination $targetSharedPyd -Force
  Copy-Item -Path $extPyd -Destination $targetMcpPyd -Force
  Write-Host "Installed _flai_native.pyd into $flPyDir and $mcpDir"
} else {
  Write-Warning "_flai_native.pyd not found at $extPyd - build with cargo first!"
}
Write-Host "OK! Installed extended MCPTools.pyc into $mcpDir"
Write-Host "Please restart FL Studio via FLAI to load all 92 native MCP tools."
