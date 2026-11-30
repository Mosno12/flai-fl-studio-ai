#requires -Version 5.1
<#
    FLAI-мод: однокликовая установка в профиль пользователя (без администратора).

      powershell -ExecutionPolicy Bypass -File installer\install.ps1
      powershell -ExecutionPolicy Bypass -File installer\install.ps1 -Uninstall

    Скрипт идемпотентен: повторный запуск пересобирает и перезаписывает файлы.
#>
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$NoShortcut,
    [string]$FlDir = (Join-Path $env:ProgramFiles 'Image-Line\FL Studio 2026')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Repo = Split-Path $PSScriptRoot -Parent
$Home_ = Join-Path $env:LOCALAPPDATA 'flai'
$Bin = Join-Path $Home_ 'bin'
$Launcher = Join-Path $Bin 'flai-launcher.exe'
$Patcher = Join-Path $Bin 'flai-patcher.exe'
$StartMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$Desktop = [Environment]::GetFolderPath('Desktop')
$ShortcutName = 'FLAI FL Studio.lnk'

function Write-Step([string]$Text) { Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  ok  $Text" -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host "  !   $Text" -ForegroundColor Yellow }
function Fail([string]$Text) { Write-Host "  x   $Text" -ForegroundColor Red; exit 1 }

function Get-UserPath {
    $value = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ([string]::IsNullOrWhiteSpace($value)) { return @() }
    return @($value -split ';' | Where-Object { $_ -ne '' })
}

function Set-UserPath([string[]]$Parts) {
    $joined = ($Parts | Select-Object -Unique) -join ';'
    [Environment]::SetEnvironmentVariable('Path', $joined, 'User')
}

function New-Shortcut([string]$Where) {
    if ($NoShortcut) { return }
    $path = Join-Path $Where $ShortcutName
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($path)
    $lnk.TargetPath = $Launcher
    $lnk.Arguments = '--patch'
    $lnk.WorkingDirectory = $Bin
    $lnk.Description = 'FLAI: ИИ-чат в FL Studio'
    $lnk.IconLocation = "$Launcher,0"
    $lnk.Save()
    Write-Ok "ярлык: $path"
}

function Remove-Shortcuts {
    foreach ($dir in @($StartMenu, $Desktop)) {
        $path = Join-Path $dir $ShortcutName
        if (Test-Path -LiteralPath $path) {
            Remove-Item -LiteralPath $path -Force
            Write-Ok "удалён ярлык: $path"
        }
    }
}

if ($PSVersionTable.PSVersion.Major -ge 6 -and -not $IsWindows) {
    Fail 'поддерживается только Windows'
}

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
    Write-Step 'Удаление FLAI'
    Remove-Shortcuts
    $parts = Get-UserPath | Where-Object { $_ -ne $Bin }
    Set-UserPath $parts
    [Environment]::SetEnvironmentVariable('FLAI_REPO', $null, 'User')
    if (Test-Path -LiteralPath $Home_) {
        Remove-Item -LiteralPath $Home_ -Recurse -Force
        Write-Ok "удалён $Home_ (включая .orig-бэкапы в bin, если были)"
    }
    Write-Host ''
    Write-Host 'FLAI удалён. Папка проекта и patches/ не тронуты.' -ForegroundColor Green
    exit 0
}

# ------------------------------------------------------------------ install
Write-Step 'Проверка окружения'
if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Fail 'cargo не найден. Установите Rust (https://rustup.rs) и повторите.'
}
$flExe = Join-Path $FlDir 'FL64.exe'
if (-not (Test-Path -LiteralPath $flExe)) {
    Fail "FL Studio 2026 не найдена: $flExe. Укажите -FlDir <папка FL>."
}
$flVersion = (Get-Item -LiteralPath $flExe).VersionInfo.ProductVersion
if ($flVersion -notmatch '^26\.1\.') {
    Fail "ожидалась FL Studio 26.1.x, найдена $flVersion."
}
Write-Ok "FL Studio $flVersion"
Write-Ok "каталог проекта: $Repo"

Write-Step 'Сборка release'
Push-Location $Repo
try {
    & cargo build --release --manifest-path (Join-Path $Repo 'apps\patcher\Cargo.toml')
    if ($LASTEXITCODE -ne 0) { Fail 'сборка flai-patcher не удалась' }
    & cargo build --release --manifest-path (Join-Path $Repo 'apps\launcher\Cargo.toml')
    if ($LASTEXITCODE -ne 0) { Fail 'сборка flai-launcher не удалась' }
} finally {
    Pop-Location
}
Write-Ok 'сборка завершена'

Write-Step 'Установка'
New-Item -ItemType Directory -Path $Bin -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $Repo 'apps\patcher\target\release\flai-patcher.exe') -Destination $Patcher -Force
Copy-Item -LiteralPath (Join-Path $Repo 'apps\launcher\target\release\flai-launcher.exe') -Destination $Launcher -Force
Write-Ok $Patcher
Write-Ok $Launcher

$parts = Get-UserPath
if ($parts -notcontains $Bin) { Set-UserPath ($parts + $Bin); Write-Ok "PATH (пользователь) += $Bin" }
else { Write-Ok 'PATH уже содержит каталог bin' }
[Environment]::SetEnvironmentVariable('FLAI_REPO', $Repo, 'User')
Write-Ok "FLAI_REPO=$Repo"

New-Shortcut $StartMenu
New-Shortcut $Desktop

Write-Step 'Проверка манифестов патчей (dry-run, без записи)'
$manifests = @(Get-ChildItem -Path (Join-Path $Repo 'patches') -Filter '*.json' -ErrorAction SilentlyContinue)
if ($manifests.Count -eq 0) {
    Write-Warn 'в patches\ нет JSON-манифестов — runtime-патчи будут пропущены'
} else {
    $env:FLAI_REPO = $Repo
    foreach ($m in $manifests) {
        $manifestObj = Get-Content -LiteralPath $m.FullName -Raw | ConvertFrom-Json
        $targetName = [string]$manifestObj.file
        $targetPath = Join-Path $FlDir $targetName
        if (-not (Test-Path -LiteralPath $targetPath)) {
            $targetPath = Join-Path (Join-Path $FlDir 'Shared') $targetName
        }
        $manifestFlDir = if (Test-Path -LiteralPath $targetPath) { Split-Path -Parent $targetPath } else { $FlDir }
        & $Patcher verify --manifest $m.FullName --dry-run --fl-dir $manifestFlDir 2>&1 | ForEach-Object { "    $_" }
        if ($LASTEXITCODE -eq 0) { Write-Ok "манифест совместим: $($m.Name)" }
        elseif ($LASTEXITCODE -eq 3) { Write-Warn "версия/SHA не совпала: $($m.Name) (патч будет пропущен)" }
        else { Write-Warn "проверка не прошла ($LASTEXITCODE): $($m.Name)" }
    }
}

Write-Host ''
Write-Host 'FLAI установлен.' -ForegroundColor Green
Write-Host ''
Write-Host 'Запуск:'
Write-Host '  flai-launcher --patch      запустить FL и применить runtime-патчи'
Write-Host '  flai-launcher              запустить FL без патчей'
Write-Host '  flai-patcher verify --manifest patches\sandbox.json --dry-run'
Write-Host '  flai-patcher apply|restore --manifest patches\sandbox.json'
Write-Host ''
Write-Host 'Удаление:  powershell -ExecutionPolicy Bypass -File installer\install.ps1 -Uninstall'
