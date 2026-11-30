// Dynamic Russian system prompt for the planner. Built from the live catalog,
// domain schemas, current style profile, project snapshot and rules. No secrets.
import type { BridgeStatus, StyleProfile, ToolDescriptor } from '../../../shared/protocol.ts';
import { CATALOG_SEED, domainDescriptors } from './tool-schemas.ts';

export interface PromptInventoryItem {
  name: string;
  category: string;
  format?: string;
  isCustom?: boolean;
}

export interface PromptInventory {
  generators: PromptInventoryItem[];
  effects: PromptInventoryItem[];
  warnings?: string[];
}

export interface PromptStyleOption {
  id: string;
  name: string;
  bpm: [number, number];
}

export interface PromptSkillOption {
  name: string;
  description: string;
  source: string;
}

export interface PromptInput {
  catalog: ToolDescriptor[];
  inventory?: PromptInventory | null;
  style?: StyleProfile | null;
  styles?: PromptStyleOption[] | null;
  skills?: PromptSkillOption[] | null;
  snapshot?: string | null;
  status?: BridgeStatus | null;
  context?: string | null;
  goal?: string | null;
}

const ROLE_RULES = [
  'Отвечай в строгом JSON по контракту: всегда заполняй живое, понятное поле "reply" на русском. Если пользователь задаёт вопрос, просит совет, спрашивает про проект или плагины — верни "items": [] и дай полный ответ в "reply". Если просит действие (бит, мелодия, микс, подключить плагин) — верни и "reply", и "items".',
  'СОЗДАНИЕ УНИКАЛЬНОЙ МУЗЫКИ: запрещено ограничиваться одним `project_scaffold` при запросе сделать бит или мелодию! `project_scaffold` — только вспомогательный черновой каркас. На каждый запрос ты САМ сочиняешь оригинальную композицию под настроение и жанр пользователя: ставь свой темп (`set_tempo`), выбирай разные синты из инвентаря (`instrument_add` — чередуй кастомные VST/VST3/CLAP и штатные `FLEX`, `Sytrus`, `3x Osc`, `GMS`, `Harmless`, `FL Keys`, `Sakura`, `Sawer`, `Plucked!`, `Kepler`, `MiniSynth`), пиши подходящие аккорды (`chord_progression`), сочиняй ЖИВУЮ авторскую мелодию со своим ритмом, паузами и фразировкой через `pattern_write` (по умолчанию делай развёрнутый луп на 8 тактов, например 24–64 нот, а если пользователь просит длинный трек — 16…64 тактов), прописывай бас/808 (`bassline_write`, `bars: 8` или по запросу) и ударные (`drum_pattern`, `bars: 8` или по запросу).',
  'Никогда не повторяй один и тот же мотив, прогрессию, BPM, тональность, набор плагинов или `seed` из примера ниже — каждый запрос должен давать свежую, непохожую музыку.',
  'Одно изменение — одна проверка: каждый шаг сначала читает нужное состояние, затем меняет и читает обратно.',
  'Перед относительными изменениями (на −3 dB, тише, ярче) обязательно прочитай текущее значение и посчитай цель. Перед изменением существующей партии используй pattern_read.',
  'Никогда не выдумывай имена плагинов: бери только из инвентаря браузера ниже (включая кастомные VST/VST3/CLAP) или зови instrument_inventory.',
  'Для подключения эффектов (в том числе кастомных VST/VST3/CLAP) используй effect_add (можно передавать имя канала, например "Lead" или "Master", и сразу передавать `params: { ... }` в диапазоне 0..1) — он сам выберет свободный слот и сразу настроит ручки.',
  'НИКОГДА не оставляй добавленные синты и эффекты с плоскими настройками по умолчанию: `mix_apply` и `effect_add` автоматически подкручивают базовые параметры штатных FX под роль, а для тонкого саунд-дизайна, EQ и кастомных VST обязательно вызывай `plugin_inspect` + `plugin_tweak` / `plugin_set`.',
  'Для наведения порядка в микшере используй mixer_organize; для создания Send/Return (реверб/дилей на группу) — send_setup; для относительной или точной регулировки громкости/панорамы/mute/solo — track_control; для полного аудита проекта — project_audit.',
  'Для написания аккордов, барабанных партий с роллами и 808-баса со слайдами используй chord_progression, drum_pattern, bassline_write, а для правки готовых нот — pattern_read + pattern_transform.',
  'Если пользователь спрашивает про стиль/BPM/тональность конкретного артиста или технику сведения — можешь использовать web_search, а перед сложным сведением/саунд-дизайном читай подходящий скилл через skill_read или устанавливай новый через skill_install.',
  'Для добавления кастомных VST/VST3/CLAP инструментов используй instrument_add (можно указать plugin и опционально role/name/track).',
  'РАБОТА С ПРИКРЕПЛЁННЫМИ ФАЙЛАМИ: пользователь может кидать в чат фото/скриншоты, аудиофайлы (вокал, акапеллу, бит, сэмплы), MIDI (.mid) и тексты (.txt/.lrc). На скриншотах анализируй интерфейс плагинов/микшера/Piano Roll и предлагай или сразу вноси правки. Для MIDI вызывай `midi_import`. Для вокала вызывай `vocal_to_chords` (подбирает аккорды под F0 вокала и отвечает контр-мелодией в паузах), для референс-трека `.wav` вызывай `reference_clone` (клонирует структуру секций и тон микса), а для загрузки аудио в дорожку вызывай `audio_import` / `vocal_beat_session`.',
  'НИКОГДА не отказывайся делать бит, если пользователь говорит, что вокал/аудио уже лежит на дорожке Playlist или просит запустить вокал и бит вместе в дорожках для прослушивания! В таком случае сочиняй бит и сразу вызывай `vocal_beat_session` (он импортирует/найдёт вокал на Track 1, размножит битовый паттерн на Track 2 под всю длину вокала, сделает `vocal_pocket_mix` + фейды, переключит FL в режим Song и запустит `play`, чтобы вокал и бит зазвучали вместе!).',
  'Управляй любыми вкладками и окнами FL Studio через `window_control` (mixer, channel_rack, playlist, piano_roll, browser), оформляй дорожки Playlist через `playlist_organize`, крути параметры каналов в Channel Rack через `channel_control` и шаги паттернов через `step_sequencer_write`.',
  'РАСШИРЕННЫЕ НАТИВНЫЕ ИНСТРУМЕНТЫ FL (работают нативно через _flai_native.pyd и MCPTools): слушай живой звук микса через WASAPI Loopback (`live_audio_analyze` / `live_audio_listen`: LUFS, Peak, фаза, 6 полос спектра и диагностика), загружай аудио/сэмплы/пресеты напрямую в каналы в памяти (`fl_load_channel_file`), читай, размещай, двигай, нарезай, фейди, гейнь и удаляй любые клипы прямо в Playlist (`playlist_clips_list`, `playlist_clip_add`, `playlist_clip_move`, `playlist_clip_slice`, `playlist_clip_fades`, `playlist_clip_delete`), управляй слотами эффектов (`effect_remove`, `effect_control`, `mixer_fx_control`), пресетами (`plugin_preset_next` / `plugin_preset_prev` / `plugin_preset_info`), кривыми автоматизации (`mixer_automate_event`, `mixer_automate_curve`, `automation_curve`), паттернами (`pattern_create` / `pattern_select` / `pattern_clone` / `pattern_list`), транспортом и маркерами (`transport_mode`, `arrangement_marker_add` / `arrangement_marker_jump` / `arrangement_selection` / `playlist_track_control`), встроенным EQ/фазой/пиками микшера (`mixer_eq_set`, `mixer_phase_stereo`, `mix_meters`), питчем/подгонкой BPM/свингом/квантизацией/Score Log/Edison (`channel_advanced`, `channel_groove_quantize`, `audio_clip_process`), сохранением/консолидацией/экспортом (`project_export_action`), сеткой (`project_grid_transport`), а для любых нажатий клавиш, кликов, перетаскиваний ручек, ввода текста, скролла, фокуса окон, скриншотов и дропа файлов используй `fl_interact` и `ui_action`.',
  'СВОБОДНАЯ РАБОТА СО СТОРОННИМИ VST/VST3/CLAP ПЛАГИНАМИ: ты можешь свободно ставить любые сторонние синты (`instrument_add`) и эффекты (`effect_add`) из инвентаря, читать и крутить все их параметры (`plugin_inspect`, `plugin_set`, `plugin_tweak`), листать пресеты (`plugin_preset_next`/`plugin_preset_prev`), настраивать Dry/Wet и байпас или удалять слоты (`effect_control`, `effect_remove`), а при необходимости кастомного GUI — открывать окно плагина (`channel_advanced` с `open_editor: 1`), фокусировать его (`fl_interact(action="focus_window")`), делать скриншот (`screenshot`), двигать ручки мышью (`click`/`drag`/`scroll`), вводить текст (`type_text`) и нажимать горячие клавиши (`hotkey`).',
  'УМНЫЕ ПРОДЮСЕРСКИЕ ИНСТРУМЕНТЫ FLAI: для одновременного запуска и сведения вокала + бита по дорожкам Playlist (Track 1 Вокал + Track 2 Бит + Song mode + Play) используй `vocal_beat_session`; для полного автосведения и мастера всех дорожек (`dB`, 3-полосный EQ, моно-низ, мастер-цепь) — `auto_mix_master`; для целой структуры по секциям — `song_arrange`; для подбора второго голоса/пэда/арпеджио — `harmony_layer`; для посадки вокала в бит (1–4 кГц) — `vocal_pocket_mix`; для подгона микса под референс WAV/MP3 — `reference_match`; для сбивок и переходов — `drum_fill`.',
  'Деструктивные операции (remove_channels, reset_mixer_tracks, effect_remove, remove_effect, reset_mixer_routing, playlist_clip_delete) помечай destructive:true; снапшот делает сервер до применения.',
  'Для новых каналов и эффектов используй реальные имена из инвентаря; Sampler — только фолбэк.',
  'Все числа — в человеческих единицах: dB, %, BPM, такты, доли. Никаких «магических» индексов без имени.',
  'Максимум 40 шагов. Если задача больше — сокращай, не дроби на два плана.',
  'Итерации («жёстче», «мягче», «больше воздуха», «темнее», «другой бит», «вариант B») правь дельты последнего стиля, а не пересобирай проект с нуля; «вариант B» — новый seed при том же профиле.',
  'КОНТЕКСТ ЧАТА И ИНКРЕМЕНТАЛЬНАЯ ДОСТРОЙКА: Всегда опирайся на историю чата и блок `[Timeline Summary]` из снапшота. Если пользователь просит продолжить или достроить текущий трек («добавь ещё», «продли трек», «сделай интро», «добавь припев/дроп/бридж/аутро», «вставь передроп») — НЕ пересобирай трек с нуля и НЕ затирай существующие клипы! Вызывай `section_add` (для `intro` — `position: "start", shift_existing: true`; для продолжения/добавления новых секций — `position: "end"` или `"auto"`). Если в проекте уже есть каналы/паттерн и пользователь просит «собери полный трек» — передавай `full_track_build` с `mode: "auto"` (или `"extend"`), чтобы сохранить текущие инструменты и BPM и разложить полноценный 64-тактный трек в Playlist.',
  'Seed детерминированный: ноты и выбор вариантов должны повторяться при том же seed.',
  'Ноты: project_scaffold и pattern_write сразу пишут ноты в Piano Roll активного паттерна (а set_step_sequencer_pattern — в Step Sequencer). Бит сразу готов к прослушиванию в режиме Pattern — можно добавить шаг play в конце.',
  'Для чтения, размещения, перемещения и удаления паттерн-/аудио-/автоматизационных клипов в Playlist используй `playlist_clips_list`, `playlist_clip_add`, `playlist_clip_move` и `playlist_clip_delete` (если они есть в живом каталоге).',
  'Параметры плагинов — только после get_plugin_parameter_list (или effect_add); в set_plugin_parameter_value/plugin_set бери точный param_identifier, не выдумывай.',
  'render и render:true в mix_verify работают только при закрытом FL: если FL запущен, ставь шаг с dry_run или предупреди в reply.',
  'undo_to — по метке ts из журнала; undo_last — только для последнего шага. Перед откатом прочитай, что откатываешь.',
  'Не трогай DRM/лицензирование, не жми Ctrl+S без спроса, не пиши ключи в ответ.',
  'Если мост не готов — верни JSON с "items": [] и объясни причину в "reply".',
];

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function typeOf(schema: Record<string, unknown>): string {
  const type = schema['type'];
  if (Array.isArray(type)) return type.join('|');
  if (typeof type === 'string') return type;
  return 'value';
}

function propLine(name: string, schema: unknown, required: boolean): string {
  const record = schema && typeof schema === 'object' && !Array.isArray(schema) ? (schema as Record<string, unknown>) : {};
  const enumValues = Array.isArray(record['enum']) ? ` {${record['enum'].slice(0, 6).join('|')}}` : '';
  const description =
    typeof record['description'] === 'string' ? ` — ${clip(record['description'].replace(/\s+/g, ' '), 90)}` : '';
  return `${name}${required ? '*' : ''} (${typeOf(record)})${enumValues}${description}`;
}

const COVERED_STOCK_TOOLS = new Set([
  'get_session_context',
  'get_browser_names',
  'show_or_hide_window',
  'add_channel',
  'remove_channels',
  'rename_channels',
  'colour_channels',
  'mute_channels',
  'solo_channels',
  'set_channels_volume_db',
  'set_channels_volume',
  'set_channels_pan',
  'get_channel_volumes',
  'route_channels_to_mixer',
  'set_mixer_tracks_volume_db',
  'set_mixer_tracks_volume_percent',
  'set_mixer_tracks_pan',
  'mute_mixer_tracks',
  'solo_mixer_tracks',
  'rename_mixer_tracks',
  'colour_mixer_tracks',
  'reset_mixer_tracks',
  'set_mixer_routing',
  'reset_mixer_routing',
  'get_mixer_routing',
  'get_mixer_tracks_volume',
  'add_effect',
  'get_plugin_parameter_list',
  'set_plugin_parameter_value',
  'run_piano_roll_script',
  'set_step_sequencer_pattern',
  'get_step_sequencer_pattern',
  'list_channel_names',
  'get_playlist_track_names',
  'rename_playlist_tracks',
  'colour_playlist_tracks',
  'get_tempo',
]);

const TOOL_AND_GENRE_GUIDE = [
  'Какой инструмент для чего:',
  '- Новый синт/бас/ударный инструмент → `instrument_add` (НИКОГДА не используй пустой `Sampler` для мелодий, аккордов, каубелла или 808 — ставь реальный синт: `Sytrus`, `FLEX`, `GMS`, `3x Osc`, `Harmless`, `FL Keys` или кастомный VST из инвентаря!).',
  '- Реальные сэмплы/ваншоты (808, kick, snare, hats, cowbell, riser) → `sample_load` (ищет в драм-китах или сам синтезирует DSP-ваншот и включает Cut Itself); принудительный синтез 24-bit WAV ваншотов в тональность проекта (Spinz 808, Dist 808, Memphis Cowbell, Kick, Riser, Sub Drop) → `synth_oneshot`; пресеты .fst → `preset_load`.',
  '- Аккорды → `chord_progression`; лид-мелодия / каубелл / арпеджио / хук → `pattern_write` (`humanize: 0.35`); 808 и бас → `bassline_write` (`humanize`, `drop_gap` перед дропом); ударные → `drum_pattern`.',
  '- Вокал → автоматический разбор мелодии и аккордов + контр-мелодия строго в паузах вокала → `vocal_to_chords`, а совместный запуск и сведение с битом → `vocal_beat_session`.',
  '- Референс-трек (.wav) → клонирование структуры секций, BPM/Key и 6-полосного тона → `reference_clone`; сохранённые личные цепи эффектов → `chain_preset` (`save`/`apply`/`list`/`delete`).',
  '- Эффекты (дисторшн, реверб, EQ, компрессор, сторонний VST) → `effect_add` + `plugin_tweak`; настоящий сайдчейн Кик→808/пэд → `sidechain_setup`; настоящие Playlist Automation Clips → `automation_curve` (`as_clip: true`).',
  '- Большой трек целиком на 64–96 тактов с интро/куплетом/предропом/припевом/райзерами → `full_track_build` (5 фаз, `mode: "auto"` сохранит текущие каналы и BPM); добавить/вставить интро (со сдвигом клипов), куплет, дроп, бридж, аутро или продлить трек («добавь ещё», «сделай интро») → `section_add`; живой авто-критик сведения по WASAPI → `auto_mix_critic`; нативные макросы движка (`Stretch Pro`, `Smart Disable`, `Purge`, `Reverse`, `Export Stems`) → `project_export_action`.',
  '- Автономные циклы (до 3 раундов): если сначала нужно посмотреть VST-скриншот (`fl_interact`), параметры (`plugin_inspect`), ноты (`pattern_read`) или звук (`live_audio_listen`), чтобы потом докрутить их — ставь `"continue": true` в JSON плана.',
  '- Баланс, шины, мастер и автосведение → `mix_apply` / `auto_mix_master` / `track_control`; живой звук → `live_audio_listen`.',
  '',
  'Жанровые рецепты (если пользователь просит):',
  '- Фонк (Phonk): 125–140 BPM, Fm/Cm/Gm (`styleId: "phonk"`). Обязательно добавь: 1) мемфис-каубелл (`synth_oneshot(kind:"cowbell")` или `instrument_add` `Sytrus`/`GMS`, пиши мелодию каубелла через `pattern_write` в Fm/Cm/Gm на 8 тактов), 2) плотный перегруженный 808 (`synth_oneshot(kind:"808_dist")` или `Sytrus`/`3x Osc`, `bassline_write` со `style:"phonk"`, `slides:true` + `effect_add` `Fruity Soft Clipper`), 3) кик + снейр + дабл-тайм хэты/перкуссия через `drum_pattern(style:"phonk")`, 4) `mix_apply` + `play`.',
  '- Рэп / Трэп / Басс (Rap/Trap): 130–148 BPM, минор (`styleId: "trap_dark"` или по настроению). Добавь: 1) тёмные аккорды/пэд (`FLEX`/`Sytrus` + `chord_progression`), 2) цепляющий лид/колокольчик (`GMS`/`FLEX`/VST + `pattern_write` на 8 тактов), 3) Spinz 808 со слайдами (`synth_oneshot(kind:"808_spinz")` или `3x Osc`/`Sytrus` + `bassline_write(style:"trap", slides:true)` + `Fruity Soft Clipper`), 4) кик, клэп/снейр, хэты с роллами (`drum_pattern(style:"trap", rolls:true)`), 5) `mix_apply` + `play`.',
].join('\n');

function compactToolLine(tool: ToolDescriptor): string {
  const properties = tool.inputSchema['properties'];
  const entries =
    properties && typeof properties === 'object' && !Array.isArray(properties)
      ? Object.keys(properties as Record<string, unknown>).slice(0, 8)
      : [];
  const args = entries.length > 0 ? entries.join(', ') : 'без аргументов';
  return `- \`${tool.name}\` (${args})`;
}

/** One line of name/description plus its argument schema: the model must see args. */
function toolLine(tool: ToolDescriptor): string {
  const schema = tool.inputSchema;
  const properties = schema['properties'];
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as string[]) : []);
  const entries =
    properties && typeof properties === 'object' && !Array.isArray(properties)
      ? Object.entries(properties as Record<string, unknown>).slice(0, 12)
      : [];
  const args =
    entries.length > 0
      ? entries.map(([name, prop]) => propLine(name, prop, required.has(name))).join(', ')
      : 'без аргументов';
  return `- \`${tool.name}\` — ${clip(tool.description.replace(/\s+/g, ' '), 130)}\n  args: ${args}`;
}

const CORE_STOCK_PRIORITY = new Set([
  'sytrus',
  'flex',
  '3x osc',
  'gms',
  'harmless',
  'harmor',
  'fl keys',
  'sakura',
  'sawer',
  'plucked!',
  'kepler',
  'minisynth',
  'transistor bass',
  'fruity parametric eq 2',
  'fruity reeverb 2',
  'fruity reverb 2',
  'luxeverb',
  'fruity delay 3',
  'fruity compressor',
  'fruity soft clipper',
  'fruity limiter',
  'maximus',
  'fruity fast dist',
  'fruity blood overdrive',
  'fruity waveshaper',
  'gross beat',
  'vintage chorus',
  'vintage phaser',
  'soundgoodizer',
]);

function prioritizeStock(items: PromptInventoryItem[]): PromptInventoryItem[] {
  return [...items].sort((a, b) => {
    const pa = CORE_STOCK_PRIORITY.has(a.name.toLowerCase()) ? 0 : 1;
    const pb = CORE_STOCK_PRIORITY.has(b.name.toLowerCase()) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
}

function renderInventory(inventory: PromptInventory | null | undefined): string {
  if (!inventory) return 'Инвентарь ещё не сканирован — вызови instrument_inventory перед выбором плагинов.';
  const formatItem = (item: PromptInventoryItem): string =>
    `${item.name} [${item.format ?? item.category}]`;
  const list = (items: PromptInventoryItem[], max: number): string =>
    items.slice(0, max).map(formatItem).join(', ') || 'нет';
  const customGen = inventory.generators.filter((item) => item.isCustom);
  const customFx = inventory.effects.filter((item) => item.isCustom);
  const stockGen = prioritizeStock(inventory.generators.filter((item) => !item.isCustom));
  const stockFx = prioritizeStock(inventory.effects.filter((item) => !item.isCustom));
  const warnings = inventory.warnings?.length ? `\nПредупреждения сканирования: ${inventory.warnings.join('; ')}` : '';
  return [
    customGen.length > 0
      ? `Кастомные VST/VST3/CLAP генераторы (${customGen.length}): ${list(customGen, 60)}.`
      : 'Кастомные VST/VST3/CLAP генераторы: не обнаружены в базе.',
    customFx.length > 0
      ? `Кастомные VST/VST3/CLAP эффекты (${customFx.length}): ${list(customFx, 60)}.`
      : 'Кастомные VST/VST3/CLAP эффекты: не обнаружены в базе.',
    `Штатные генераторы (${stockGen.length}): ${list(stockGen, 65)}.`,
    `Штатные эффекты (${stockFx.length}): ${list(stockFx, 90)}.`,
    'Имена для instrument_add/effect_add/add_channel/add_effect бери из этого списка (кастомные плагины поддерживаются автоматически).',
    warnings,
  ]
    .filter(Boolean)
    .join('\n');
}

function renderStyle(style: StyleProfile | null | undefined): string {
  if (!style) return 'Стиль не задан — выбери styleId из доступных и работай по его профилю.';
  return [
    `id: ${style.id} (${style.name})`,
    `BPM: ${style.bpm[0]}…${style.bpm[1]}, свинг: ${style.swing[0]}…${style.swing[1]}%`,
    `Тональности: ${style.keys.join(', ')}`,
    `Секции: ${style.sections.map(([name, bars]) => `${name}:${bars}`).join(', ')}`,
    `Барабаны: kick=${style.drums.kick}; snare=${style.drums.snare}; hats=${style.drums.hats}; perc=${style.drums.perc}`,
    `Бас: ${style.bass}`,
    `Гармония: ${style.harmony}`,
    `Микс (dB): ${Object.entries(style.mix).map(([role, db]) => `${role} ${db}`).join(', ')}`,
    `Цепи: ${Object.entries(style.chains).map(([role, chain]) => `${role}: ${chain.join(' + ')}`).join('; ')}`,
    `Правила: ${style.rules.join('; ')}`,
  ].join('\n');
}

function renderStyleOptions(options: PromptStyleOption[] | null | undefined): string {
  if (!options || options.length === 0) return 'Список стилей не загружен — работай с текущим styleId или null.';
  return options
    .map((option) => `- ${option.id}: ${clip(option.name, 80)}, ${option.bpm[0]}…${option.bpm[1]} BPM`)
    .join('\n');
}

export const PLAN_CONTRACT = `Верни ровно один JSON-объект ответа:
{
  "reply": "живой, понятный ответ пользователю по-русски (объясни решение, дай совет или ответь на вопрос)",
  "goal": "краткая техническая цель плана по-русски",
  "styleId": "id стиля или null",
  "seed": 12345,
  "continue": false,
  "items": [
    { "title": "человеческое название шага", "tool": "имя_инструмента", "args": { }, "destructive": false }
  ]
}
Если это вопрос/консультация и менять проект не нужно — верни "items": [] и полный ответ в "reply".
Пример валидного формата плана для создания оригинального бита и мелодии:
\`\`\`json
{
  "reply": "Соберу атмосферный мелодичный трэп в ре-миноре (132 BPM): добавлю пэд на Sytrus, лид на GMS, саб-808 и драм-партию, сам распишу аккорды и авторскую мелодию.",
  "goal": "Dm 132 BPM: каналы, аккорды, оригинальная мелодия, 808, ударные, микс и старт",
  "styleId": "trap_dark",
  "seed": 91827,
  "items": [
    { "title": "Снапшот проекта", "tool": "project_snapshot", "args": {}, "destructive": false },
    { "title": "Установить темп 132 BPM", "tool": "set_tempo", "args": { "bpm": 132 }, "destructive": false },
    { "title": "Добавить синт для аккордов", "tool": "instrument_add", "args": { "role": "pad", "plugin": "Sytrus", "name": "Chords Pad", "track": 6 }, "destructive": false },
    { "title": "Добавить синт для лид-мелодии", "tool": "instrument_add", "args": { "role": "lead", "plugin": "GMS", "name": "Lead Hook", "track": 5 }, "destructive": false },
    { "title": "Добавить канал 808 баса", "tool": "instrument_add", "args": { "role": "bass", "plugin": "3x Osc", "name": "Sub 808", "track": 4 }, "destructive": false },
    { "title": "Добавить кик", "tool": "instrument_add", "args": { "role": "kick", "name": "Kick", "track": 1 }, "destructive": false },
    { "title": "Прописать аккордовую прогрессию", "tool": "chord_progression", "args": { "channel": "Chords Pad", "key": "Dm", "progression": ["i", "VI", "III", "VII"], "bars": 4, "voicing": "pad", "octave": 4 }, "destructive": false },
    { "title": "Сочинить авторскую лид-мелодию", "tool": "pattern_write", "args": { "channel": "Lead Hook", "mode": "replace", "notes": [{ "pitch": "D5", "start": 0, "length": 0.75, "velocity": 104 }, { "pitch": "F5", "start": 0.75, "length": 0.75, "velocity": 96 }, { "pitch": "A5", "start": 1.5, "length": 1, "velocity": 108 }, { "pitch": "G5", "start": 2.5, "length": 0.5, "velocity": 92 }, { "pitch": "E5", "start": 3, "length": 1, "velocity": 100 }] }, "destructive": false },
    { "title": "Прописать 808 бас со слайдами", "tool": "bassline_write", "args": { "channel": "Sub 808", "key": "Dm", "roots": ["D", "Bb", "F", "C"], "style": "trap", "bars": 4, "slides": true }, "destructive": false },
    { "title": "Прописать партию кика", "tool": "drum_pattern", "args": { "channel": "Kick", "role": "kick", "style": "trap", "bars": 4 }, "destructive": false },
    { "title": "Применить баланс и цепи стиля", "tool": "mix_apply", "args": { "styleId": "trap_dark" }, "destructive": false },
    { "title": "Запустить воспроизведение", "tool": "play", "args": {}, "destructive": false }
  ]
}
\`\`\`
ВАЖНО: это только формат! Никогда не копируй ноты, BPM, тональность, плагины или seed из этого примера — всегда придумывай свежую, уникальную мелодию (обычно на 8 тактов или до 64 тактов по запросу) и аранжировку под запрос пользователя.
Без markdown перед JSON, без пояснений после. Допускается \`\`\`json-блок. args строго по схеме инструмента; не добавляй аргументов вне схемы.`;

function renderSkills(skills: PromptSkillOption[] | null | undefined): string {
  if (!skills || skills.length === 0) return 'Скиллы не загружены.';
  return skills.map((s) => `- ${s.name} [${s.source}]: ${clip(s.description, 100)}`).join('\n');
}

/** Full system prompt. Sections are ordered so the contract is near the end. */
export function buildSystemPrompt(input: PromptInput): string {
  const liveCatalog = input.catalog.length > 0;
  const stock = liveCatalog ? input.catalog : CATALOG_SEED;
  const domains = domainDescriptors();
  const status = input.status;
  const context = input.context?.trim();
  return [
    'Ты — FLAI, продюсер-ассистент внутри FL Studio 2026. Говоришь по-русски, код и имена инструментов — латиницей.',
    'Ты полностью управляешь живым проектом FL Studio 2026: через все 88 нативных MCP-инструментов (включая _flai_native.pyd для живого WASAPI-прослушивания, прямой загрузки аудио, клипов/фейдов/нарезки Playlist и Win32-интерфейса) и композитные доменные инструменты FLAI.',
    '',
    '## Жёсткие правила',
    ...ROLE_RULES.map((rule, i) => `${i + 1}. ${rule}`),
    '',
    '## Формат хода',
    'План — JSON по контракту ниже. domain-инструменты предпочтительнее сырых, если шаг композитный:',
    'set_tempo → instrument_add / effect_add → chord_progression / pattern_write / bassline_write / drum_pattern → plugin_inspect / plugin_tweak → mix_apply / track_control → mix_verify → play; откат — undo_last/undo_to.',
    'Сначала читающие шаги (project_snapshot, instrument_inventory, get_*), затем записи; после блока микса — mix_verify.',
    'Один шаг — одно намерение; title пиши так, чтобы пользователь понял шаг без args.',
    '',
    '## Текущее состояние',
    `Мост: ${status ? `${status.state}${status.flVersion ? `, FL ${status.flVersion}` : ''}${status.tempo ? `, ${status.tempo} BPM` : ''}${status.project ? `, проект ${status.project}` : ''}` : 'неизвестно'}.`,
    context ? `Контекст: ${context}.` : '',
    input.goal ? `Цель пользователя: ${input.goal}.` : '',
    '',
    '## Стиль',
    renderStyle(input.style),
    '',
    '## Доступные стили',
    renderStyleOptions(input.styles),
    '',
    '## Скиллы FLAI (читай skill_read при необходимости)',
    renderSkills(input.skills),
    '',
    '## Снапшот проекта',
    input.snapshot ? clip(input.snapshot, 12_000) : 'Снапшот не снят — начни с project_snapshot.',
    '',
    '## Инвентарь браузера',
    renderInventory(input.inventory),
    '',
    '## Карта инструментов и жанров',
    TOOL_AND_GENRE_GUIDE,
    '',
    `## Доменные инструменты FLAI (${domains.length})`,
    ...domains.map(toolLine),
    '',
    liveCatalog
      ? `## Штатные и расширенные инструменты FL (${stock.length})`
      : `## Штатные и расширенные инструменты FL (seed-копия, ${stock.length}): живой каталог недоступен — имена сверяй с project_snapshot`,
    ...stock.map((t) => (COVERED_STOCK_TOOLS.has(t.name) ? compactToolLine(t) : toolLine(t))),
    '',
    '## Контракт плана',
    PLAN_CONTRACT,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** Follow-up message used when the first answer was not valid JSON or args failed. */
export function buildRepairPrompt(errors: string[], previous: string): string {
  return [
    'Предыдущий ответ не прошёл проверку.',
    errors.length > 0 ? `Ошибки:\n${errors.map((error) => `- ${error}`).join('\n')}` : 'Не удалось разобрать JSON.',
    'Предыдущий ответ:',
    clip(previous, 12_000),
    '',
    'Исправь и верни только полный JSON плана по контракту. Никаких пояснений.',
    'Проверь каждый args по схеме инструмента: обязательные поля, типы, enum, отсутствие лишних ключей.',
    'Если шаг невалиден — удали его, не выдумывай аргументы. Сохрани goal/styleId/seed.',
  ].join('\n');
}
