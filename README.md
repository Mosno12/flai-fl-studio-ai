# FLAI — ИИ-продюсер внутри FL Studio 2026

![OS](https://img.shields.io/badge/OS-Windows%20x64-0078D6?style=flat-square)
![FL Studio](https://img.shields.io/badge/FL%20Studio-2026%20(26.1.4.5589)-FF8C38?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square)
![Rust](https://img.shields.io/badge/Rust-Native%20MCP%20%2B%20Launcher-DEA584?style=flat-square)
![Tools](https://img.shields.io/badge/Tools-62%20Domain%20%2B%2092%20Native%20MCP-7C3AED?style=flat-square)
![Tests](https://img.shields.io/badge/Tests-102%20Unit%20%2B%202%20Python%20MCP-10B981?style=flat-square)

**FLAI** — автономный чат-агент и студийный продюсер, встроенный прямо в панель **Communications** внутри FL Studio 2026 через WebView2/CDP, расширенный Python MCP-мост (`MCPTools_ext.py`) и нативный Rust PEP-489 модуль (`_flai_native.pyd`).

Агент понимает контекст диалога и текущий таймлайн проекта, сочиняет оригинальные партии и аранжировки до 64–96 тактов, загружает реальные сэмплы/пресеты и сторонние VST/VST3/CLAP, настраивает сайдчейн и сведение, слушает живой микс через WASAPI Loopback и исправляет ошибки в многораундовом ReAct-цикле.

---

## Возможности

- **Автономный 3-раундовый ReAct-планировщик**: строит план, выполняет шаги в FL Studio, читает скриншоты/метрики/параметры плагинов и при ошибке автоматически подбирает замену (до 3 раундов самоисправления).
- **Полный трек в 1 клик (`full_track_build`)**: 5-фазный пайплайн на **64–96 тактов** (`Intro`, `Verse`, `Pre-Drop`, `Hook 1/2`, `Bridge`, `Outro`, райзеры, маркеры Playlist, сайдчейн Kick → 808, автосведение, Song mode). Режим `mode: "auto"` бережно сохраняет текущий BPM и каналы проекта, если в нём уже есть наработки.
- **Инкрементальная аранжировка (`section_add` + `song_arrange`)**: понимает фразы *«сделай интро»*, *«добавь ещё»*, *«продли трек»*, *«добавь второй дроп»*. При вставке `intro` автоматически сдвигает существующие клипы вправо через `playlist_clip_move`; новые секции достраивает ровно с конца текущего трека.
- **Память чата и живой таймлайн**: сохраняет историю до 16 сообщений и музыкальный профиль сессии (`ChatMusicalMeta`: BPM, тональность, стиль, длина, секции), а перед каждым ответом параллельно снимает `[Timeline Summary]` по клипам в Playlist.
- **Встроенный 24-bit WAV DSP-синтезатор (`synth_oneshot`)**: на лету генерирует ваншоты в нужную тональность (`808_spinz`, `808_dist`, `cowbell`, `kick`, `snare`, `clap`, `hihat`, `hihat_open`, `riser`, `sub_drop`, `fx_impact`) с включением `Cut Itself`.
- **Вокал и референсы (`vocal_to_chords`, `vocal_beat_session`, `reference_clone`)**: YIN F0-анализ вокала с подбором аккордов и контр-мелодии в паузах; деконструкция WAV-референсов по структуре секций и 6-полосному спектру; безопасный импорт аудио через `fl_drop_file` и тип-гвард в `_flai_native.pyd`.
- **Живой слух и авто-сведение (`live_audio_listen`, `auto_mix_critic`, `auto_mix_master`, `sidechain_setup`)**: анализ живого вывода через WASAPI Loopback (LUFS, Peak, Crest, фазовая корреляция, Stereo Width, 6 полос спектра), автоматическая маршрутизация каналов в микшер, замкнутая доводка EQ/баланса/моно-низа и сохранение пользовательских FX-цепочек (`chain_preset`).
- **Нативный Rust-мост к FL Studio (`_flai_native.pyd`)**: прямое чтение/размещение/сдвиг/нарезка/фейды клипов Playlist, Automation Clips, инъекция аудиофайлов и 13 нативных макросов `FLEngine_x64.dll` (`fl_engine_action`: Stretch Pro, Smart Disable, Purge, Consolidation и др.).
- **10 жанровых профилей (`styles/*.json`)**: `trap_dark`, `phonk`, `rage`, `drill`, `boom_bap`, `detroit`, `pluggnb`, `house`, `techno`, `lofi`.
- **Откат и журнал**: append-only `journal.jsonl`, снапшот перед деструктивными действиями, `undo_last` / `undo_to`.

---

## Что нужно установить (Требования)

Перед установкой проверь наличие следующих компонентов на **Windows 10/11 x64**:

1. **FL Studio 2026** (поддерживаемая сборка: **26.1.4.5589**, x64) — в стандартном каталоге `C:\Program Files\Image-Line\FL Studio 2026`.
2. **WebView2 Runtime** (обычно уже предустановлен в Windows 10/11 и FL Studio).
3. **Node.js 22+** (LTS / Current) — [nodejs.org](https://nodejs.org/).
4. **Rust (rustup + cargo)** — [rustup.rs](https://rustup.rs/).
5. **Visual Studio Build Tools** с рабочей нагрузкой *«Разработка классических приложений на C++»* (MSVC + Windows SDK — требуется для сборки Rust-модулей `flai-launcher`, `flai-patcher` и `_flai_native.pyd`).
6. **API-ключ LLM** (любой OpenAI-совместимый API: OpenAI, OpenRouter, DeepSeek, локальный Ollama / LM Studio и др.).

---

## Пошаговая установка

Открой **PowerShell** в корне распакованного репозитория (`fl-studio-mod`):

### 1. Установка зависимостей и сборка JS/TS-бандлов
```powershell
npm install
npm run build
```
Соберёт `apps/agent/dist/server.js`, `apps/cdp/dist/index.js`, `apps/probe/dist/cli.js` и UI панели `inject/ui/dist/ui.js`.

### 2. Сборка нативного Rust-модуля `_flai_native.pyd`
```powershell
cargo build --release --manifest-path fl-mcp-ext/native/Cargo.toml
Copy-Item -Force fl-mcp-ext/native/target/release/flai_native.dll fl-mcp-ext/_flai_native.pyd
```

### 3. Установка расширенного MCP-моста в FL Studio (UAC / права администратора)
> Делает резервную копию оригинального `MCPTools.pyc` в `MCPTools_orig.pyc` и `%LOCALAPPDATA%\flai\backups\MCPTools.pyc.orig`, компилирует `fl-mcp-ext/MCPTools_ext.py` встроенным Python от FL Studio и копирует `_flai_native.pyd`.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-mcp-ext.ps1
```

### 4. Сборка лаунчера и патчера + создание ярлыка
```cmd
installer\install.cmd
```
Скрипт соберёт `flai-launcher.exe` и `flai-patcher.exe`, установит их в `%LOCALAPPDATA%\flai\bin`, добавит папку в пользовательский `PATH`, сохранит `FLAI_REPO`, проверит манифесты `patches/*.json` и создаст ярлык **FLAI FL Studio** на Рабочем столе и в меню «Пуск».

---

## Первый запуск и настройка

1. Запусти FL Studio через ярлык **FLAI FL Studio** (или командой `flai-launcher --patch` в терминале).
2. Нажми **`Ctrl+Alt+G`** (или открой панель **Communications**), если окно чата не открылось автоматически.
3. Нажми на **шестерёнку ⚙** в шапке панели FLAI и укажи:
   - **Base URL** (например, `https://api.openai.com/v1` или локальный `http://127.0.0.1:11434/v1`)
   - **API Key** (ключ хранится локально в профиле пользователя и никогда не передаётся на страницу WebView)
   - Нажми **«Сканировать модели»** и выбери модель.

---

## Как пользоваться

### Быстрые кнопки Studio в интерфейсе
- **Полный трек** — собирает 64-тактный трек (`full_track_build`, `mode: "auto"`), сохраняя уже существующие каналы и темп проекта.
- **Авто-сведение** — запускает `auto_mix_master` + 2 итерации `auto_mix_critic`.
- **Вокал → Бит** — анализирует прикреплённый вокал и строит бит под его мелодию/паузы.
- **Сайдчейн 808** — маршрутизирует Kick → 808 и вешает `Fruity Limiter`.
- **Цепочки** — открывает библиотеку сохранённых цепочек эффектов (`chains.json`).
- **🎧 Live-метр** — замеряет живой звук выхода в реальном времени (LUFS / Peak / Stereo Width).

### Слеш-команды и примеры запросов
- Команды: `/style`, `/bpm`, `/key`, `/ab`, `/seed`.
- Примеры запросов в чат:
  - *«Сделай мрачный трэп-бит в Fm на 142 BPM на синтах из базы и покажи план»*
  - *«Сделай интро на 8 тактов перед этим битом»*
  - *«Добавь ещё один дроп и аутро в конец»*
  - *«Послушай живой микс, убери муть на нижней середине и сделай сайдчейн Kick в 808»*

---

## Структура проекта

| Папка / файл | Назначение |
| --- | --- |
| `apps/agent/` | Локальный HTTP/SSE-сервер, ReAct LLM-планировщик, 62 доменных инструмента, DSP-синтезатор, аудио/MIDI-анализатор, хранилище чатов и цепочек FX |
| `apps/cdp/` | Очередь и CDP-клиент для подключения к WebView2 внутри FL Studio |
| `apps/probe/` | CLI-утилита для прямой диагностики и вызова MCP-инструментов (`node apps/probe/dist/cli.js`) |
| `apps/launcher/` | Rust-лаунчер FL Studio 2026 с поднятием отладочного порта и инжектом UI |
| `apps/patcher/` | Rust-патчер с проверкой версии/SHA-256 и безопасным runtime-патчингом в памяти |
| `fl-mcp-ext/` | Расширение `MCPTools_ext.py` (92 инструмента) и нативный Rust-модуль `fl-mcp-ext/native/` (`_flai_native.pyd`) |
| `inject/` | Браузерный мост (`fl-bridge.js`) и интерфейс чата/телеметрии (`inject/ui/`) |
| `installer/` | Установщик `install.cmd` и `install.ps1` (включая `-Uninstall`) |
| `patches/` | Версионно-гейтированные JSON-манифесты патчей (`sandbox.json` и др.) |
| `scripts/` | Сборка (`build.mjs`), установка/удаление MCP-расширения (`install-mcp-ext.ps1`, `uninstall-mcp-ext.ps1`), проверка паттернов (`verify-patterns.py`) |
| `shared/` | Общие TypeScript-контракты протокола, журнала и типов |
| `skills/` | Встроенные продюсерские скиллы (`beat-arrangement`, `mixing-mastering`, `plugin-sound-design`, `vocal-chain`) |
| `styles/` | JSON-профили 10 жанров и `_schema.json` |
| `docs/` | Документация: `ARCHITECTURE.md`, `CONTRACTS.md`, `IDA.md`, `SAFETY.md`, `TOOLS.md`, `UNKNOWNS.md` |
| `tests/` | Автотесты: `tests/unit/*.test.mjs`, `tests/unit/mcp-ext.test.py`, `tests/e2e/` |

---

## Безопасность и удаление

- Сервер слушает только `127.0.0.1` и защищён одноразовым токеном `X-FLAI-Token`.
- Деструктивные операции требуют снапшота и подтверждения пользователя.
- Подробнее о модели безопасности: [`docs/SAFETY.md`](docs/SAFETY.md).

**Полное удаление:**
```powershell
# 1. Восстановить оригинальный MCPTools.pyc в FL Studio
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-mcp-ext.ps1

# 2. Удалить бинарники FLAI, переменную FLAI_REPO и ярлыки (без удаления папки исходников)
powershell -ExecutionPolicy Bypass -File .\installer\install.ps1 -Uninstall
```

---

## Разработка и проверка тестами

```powershell
# Проверка типов TypeScript
npm run typecheck

# Сборка JS/TS бандлов
npm run build

# Unit-тесты (102 теста)
node --test tests/unit/*.test.mjs

# Тест Python-расширения MCPTools встроенным Python FL Studio
& "C:\Program Files\Image-Line\FL Studio 2026\Shared\Python\python.exe" tests\unit\mcp-ext.test.py
```
