# Инструменты

48 штатных MCP-инструментов FL 2026. Каталог зафиксирован seed-копией `tools/catalog.seed.json`; расхождение с живым каталогом — предупреждение.

| Инструмент | Назначение | Обязательные |
|---|---|---|
| `get_session_context` | Returns a snapshot of the current FL Studio session: tempo, active channels, and modified mixer tracks (including names, volumes, panning, routing, loaded plugins, and send routing to other tracks). | — |
| `get_browser_names` | Use this tool to collect browser contents. CRITICAL PATHS TO USE: 'Plugin database' (Use this to find instruments or generators for the Channel Rack) | name, fullRecursive |
| `show_or_hide_window` | Sets the visibility state (shows or hides) of specified FL Studio window. Use for requests to open or close windows. | window_name, state |
| `get_highlight_names` | Returns a list of all currently valid UI elements that can be highlighted. Call this tool to get the exact string names required for the 'show_highlight' tool. | — |
| `show_highlight` | Highlights a toolbar icon or UI element. Use when user asks to be shown something. | item, tutorialName, tutorialCaption |
| `play` | Starts playback in FL Studio. | — |
| `stop` | Stops playback in FL Studio. | — |
| `get_tempo` | Gets the current project tempo in BPM. | — |
| `set_tempo` | Sets the project tempo. | bpm |
| `list_channel_names` | Retrieves and lists all channels in the Channel Rack with their name and plugin. Returns a numbered list showing both the channel name and the underlying plugin (useful when channels have been renamed and the plugin name differs). | — |
| `select_channels` | Selects, deselects, or toggles one or more channels in the Channel Rack. Use this when the user says 'select [instrument name]' or 'select channel [n]'. The target can be a channel name or number — no need for the word 'channel' to be present. | target_channels, selected |
| `rename_channels` | Renames one or multiple channels in a single call. If the user asks you to choose names (e.g. 'rename after colours'), generate them yourself and call this tool directly. | channel_mapping |
| `add_channel` | Use this tool to add a new instrument/generator to the channel rack. Effects are not for the channel rack. CRITICAL RULE: NEVER guess the plugin name. Before calling this tool, you MUST call get_browser_names with the path 'Plugin database' (fullRecursive=1). | plugin |
| `remove_channels` | Removes one or more channels from the Channel Rack. DESTRUCTIVE: if the matched channel's display name differs from its actual plugin (e.g. a channel named 'Sytrus' that is actually running Patcher), confirm with the user which channel they mean before removing — call list_channel_names first to check, and state both the name and plugin in your confirmation. | target_channels |
| `route_channels_to_mixer` | Routes one or more channels to a specified mixer track (useful for bus routing). | target_channels, mixer_track_target |
| `get_channel_volumes` | Returns the current volume of one or more channels in normalized, percentage and dB form. Use this before relative volume changes: - 'reduce by X dB' → get volume_db, calculate target_db = current_db - X, call set_channels_volume_db - 'reduce by X%' → get volume_percent, calculate new_percent = current_percent * (1 - X/100), convert to normalized (new_percent / 100), call set_channels_volume | target_channels |
| `set_channels_volume_db` | Sets volume for one or more channels in the Channel Rack using decibels (dB). Channel Rack volume maxes out at 0dB (unity, normalized 1.0). Accepts either a single dB value for all channels, or a per-channel mapping. For relative changes, call get_channel_volumes first, calculate each target, then pass a mapping. Never interpret 'reduce by X dB' as 'set to X dB'. | target_channels, volume_db |
| `set_channels_volume` | Sets the volume for one or more channels in the Channel Rack as a normalized value. Accepts either a single normalized value for all channels, or a per-channel mapping. For relative % changes, call get_channel_volumes first, calculate each target normalized value, then pass a mapping. For dB changes use set_channels_volume_db. | target_channels, volume |
| `set_channels_pan` | Sets the stereo pan for one or more channels in the Channel Rack. Accepts either a single pan value for all target_channels, or a per-channel mapping. | target_channels, pan |
| `set_channels_colour` | Sets the color for one or more channels in the Channel Rack. Accepts either a single colour for all target_channels, or a per-channel mapping. The default channel colour is #5C656A | target_channels, colour |
| `mute_channels` | Mutes, unmutes, or toggles the mute state of one or more channels. | target_channels, muted |
| `solo_channels` | Solos, unsolos, or toggles the solo state of one or more channels. | target_channels, value |
| `set_step_sequencer_step` | Sets a single step in the step sequencer for one or more channels. | target_channels, step_number, value |
| `set_step_sequencer_pattern` | Sets a 16-step pattern for one or more channels. Can also clear a pattern (all 0s). For vague requests like 'add a beat', call once per channel with a distinct, musically sensible pattern per role — never the same pattern for 'all' unless asked. | target_channels, pattern |
| `set_mixer_tracks_pan` | Sets stereo pan for one or more mixer tracks. Accepts either a single pan value for all target_tracks, or a per-track mapping. | target_tracks, pan |
| `get_mixer_tracks_volume` | Returns the current volume of one or more mixer tracks in normalized, percentage and dB form. Use this before relative volume changes: - 'reduce by X dB' → get volume_db, calculate target_db = current_db - X, call set_mixer_tracks_volume_db - 'reduce by X%' → get volume_percent, calculate new_percent = current_percent * (1 - X/100), call set_mixer_tracks_volume_percent with the result. | target_tracks |
| `set_mixer_tracks_volume_db` | Sets volume level for specified mixer tracks using decibels (dB). Accepts either a single dB value for all tracks, or a per-track mapping. This sets ABSOLUTE dB values. For relative changes ('reduce by 5dB'), call get_mixer_track_volumes first, calculate each target, then pass a mapping. | target_tracks, volume_db |
| `set_mixer_tracks_volume_percent` | Sets volume level for specified mixer tracks as a percentage. 100% = unity (0dB, normalized 0.8). 125% = maximum (+5.6dB, normalized 1.0). Accepts either a single percentage for all tracks, or a per-track mapping. This sets ABSOLUTE percentages. For relative changes, call get_mixer_tracks_volume first, calculate each target, then pass a mapping. | target_tracks, percent |
| `rename_mixer_tracks` | Renames one or multiple mixer tracks in a single call. If the user asks you to choose names (e.g. 'rename after instruments', 'rename randomly'), generate them yourself and call this tool directly. | track_mapping |
| `add_effect` | Add an effect plugin to mixer track slot(s). NEVER guess the plugin name — always call get_browser_names first. | plugin, target_tracks, slot_number |
| `remove_effect` | Remove effects from mixer track slot(s). This cannot be undone via script — the effect and its settings are lost. | target_tracks, slot_numbers |
| `set_mixer_tracks_colour` | Sets the color of one or more mixer tracks. Accepts either a single colour for all target_tracks, or a per-track mapping. The default mixer track colour is #636C71 | target_tracks, colour |
| `mute_mixer_tracks` | Mutes, unmutes, or toggles the mute state of one or more mixer tracks. | target_tracks, muted |
| `solo_mixer_tracks` | Solos or unsolos one or more mixer tracks. | target_tracks, value |
| `reset_mixer_tracks` | Resets one or multiple mixer tracks to their default state. This resets volume to unity (0dB), pan to center, clears custom names, removes all effect plugins, clears all send routing to other tracks, and resets colours. This can be used as a substitution for deletion if the user agrees. Deletion is possible in FL Studio but you cannot do it. | target_tracks |
| `get_mixer_routing` | Returns the full send/receive routing matrix for all active mixer tracks. Shows which tracks are sending to which destinations and at what level. Call this before setting up or modifying mixer routing. | — |
| `set_mixer_routing` | Sets up or removes a send from one mixer track to another. Use this to create send/return effects chains, group routing, or sidechain setups. To clear ALL sends from one or multiple track at once, use reset_mixer_routing instead. Call get_mixer_routing first to understand existing routing before making changes. | source_track, dest_track, active, level |
| `reset_mixer_routing` | Removes ALL send routing from one or more mixer tracks in a single call — accepts 'all', a list, or 'selected'. Restores the default send to Master after clearing. For setting up a single send, use set_mixer_routing instead. | target_tracks |
| `open_piano_roll_for_channel` | Opens the Piano Roll for a specific channel. Deselects all channels first, selects only the target channel exclusively, closes the Piano Roll if already open, then reopens it — ensuring the correct channel is always loaded even if the Piano Roll was already open on another channel. | target_channel |
| `quantize_channel` | Quickly quantizes notes of the specified channel. | channel_number |
| `get_playlist_track_names` | Returns a numbered list of all current Playlist track names. Use this before renaming to find the correct track index. | — |
| `rename_playlist_tracks` | Renames one or multiple playlist tracks in a single call. If the user asks you to choose names (e.g. 'rename after animals'), generate them yourself and call this tool directly. | track_mapping |
| `set_playlist_tracks_colour` | Sets the color of one or more playlist tracks. Accepts either a single colour for all target_tracks, or a per-track mapping. The default playlist track colour is #485156 | target_tracks, colour |
| `get_plugin_parameter_list` | Lists all parameters for a specific plugin. | target, slot_number |
| `get_plugin_parameter_value` | Gets the current value of a plugin parameter. | target, param_identifier, slot_number |
| `set_plugin_parameter_value` | Sets the value of a plugin parameter. | target, param_identifier, value, slot_number |
| `save_piano_roll_script` | Use this tool to save Piano Roll scripts. | script_name, source |
| `run_piano_roll_script` | Runs a Piano Roll script. Opens the Piano Roll first if it isn't already visible. Suggest this tool when the previous interaction saw a piano roll script being written. | source |
