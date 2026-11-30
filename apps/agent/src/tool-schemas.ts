// Frozen seed copy of the live FL MCP catalog (48 tools). The live catalog is
// fetched at runtime; this seed keeps validation and the planner working before
// the bridge answers and pins the public tool names for tests.
import type { ToolDescriptor } from '../../../shared/protocol.ts';

export const CATALOG_SEED: ToolDescriptor[] = [
  {
    name: "get_session_context",
    description: "Returns a snapshot of the current FL Studio session: tempo, active channels, and modified mixer tracks (including names, volumes, panning, routing, loaded plugins, and send routing to other tracks).",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "get_browser_names",
    description: "Use this tool to collect browser contents. CRITICAL PATHS TO USE: 'Plugin database' (Use this to find instruments or generators for the Channel Rack)",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The exact directory path to search."
        },
        "fullRecursive": {
          type: "integer",
          description: "Use 1 for deep search, 0 for direct children only."
        }
      },
      required: [
        "name",
        "fullRecursive"
      ]
    }
  },
  {
    name: "show_or_hide_window",
    description: "Sets the visibility state (shows or hides) of specified FL Studio window. Use for requests to open or close windows.",
    inputSchema: {
      type: "object",
      properties: {
        "window_name": {
          type: "string",
          description: "The name of the window. Valid names: {VALID_WINDOW_NAMES}"
        },
        "state": {
          type: "string",
          description: "The desired visibility state. Valid states: 'show', 'hide', 'open', 'close'."
        }
      },
      required: [
        "window_name",
        "state"
      ]
    }
  },
  {
    name: "get_highlight_names",
    description: "Returns a list of all currently valid UI elements that can be highlighted. Call this tool to get the exact string names required for the 'show_highlight' tool.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "show_highlight",
    description: "Highlights a toolbar icon or UI element. Use when user asks to be shown something.",
    inputSchema: {
      type: "object",
      properties: {
        "item": {
          type: "string",
          description: "The specific UI element to highlight. CRITICAL: This MUST be an exact string returned by the 'get_highlight_names' tool. DO NOT guess or substitute. If the user's requested element (e.g., 'browser') is not in the returned list, you MUST NOT substitute it with a workaround like 'Add channel'. You must leave this tool uncalled and tell the user you cannot highlight that specific item."
        },
        "tutorialName": {
          type: "string",
          description: "A short label/identifier for the tutorial step (e.g., 'Open Piano Roll'). This is shown internally and used for grouping. ALWAYS provide a value."
        },
        "tutorialCaption": {
          type: "string",
          description: "The instructional text displayed to the user along with the highlight.Keep this very brief. Never say 'click here' as the user will need to click a Continue button to remove this message."
        }
      },
      required: [
        "item",
        "tutorialName",
        "tutorialCaption"
      ]
    }
  },
  {
    name: "play",
    description: "Starts playback in FL Studio.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "stop",
    description: "Stops playback in FL Studio.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "get_tempo",
    description: "Gets the current project tempo in BPM.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "set_tempo",
    description: "Sets the project tempo.",
    inputSchema: {
      type: "object",
      properties: {
        "bpm": {
          type: "integer",
          description: "The tempo in BPM to set the project to."
        }
      },
      required: [
        "bpm"
      ]
    }
  },
  {
    name: "list_channel_names",
    description: "Retrieves and lists all channels in the Channel Rack with their name and plugin. Returns a numbered list showing both the channel name and the underlying plugin (useful when channels have been renamed and the plugin name differs).",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "select_channels",
    description: "Selects, deselects, or toggles one or more channels in the Channel Rack. Use this when the user says 'select [instrument name]' or 'select channel [n]'. The target can be a channel name or number — no need for the word 'channel' to be present.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        },
        "selected": {
          type: "integer",
          description: "1 to select, 0 to deselect, -1 to toggle."
        }
      },
      required: [
        "target_channels",
        "selected"
      ]
    }
  },
  {
    name: "rename_channels",
    description: "Renames one or multiple channels in a single call. If the user asks you to choose names (e.g. 'rename after colours'), generate them yourself and call this tool directly.",
    inputSchema: {
      type: "object",
      properties: {
        "channel_mapping": {
          type: "string",
          description: "Dictionary mapping 1-based visual channel numbers (or names) to new names. (e.g. {'1': 'Kick', '2': 'Snare'})."
        }
      },
      required: [
        "channel_mapping"
      ]
    }
  },
  {
    name: "add_channel",
    description: "Use this tool to add a new instrument/generator to the channel rack. Effects are not for the channel rack. CRITICAL RULE: NEVER guess the plugin name. Before calling this tool, you MUST call get_browser_names with the path 'Plugin database' (fullRecursive=1).",
    inputSchema: {
      type: "object",
      properties: {
        "plugin": {
          type: "string",
          description: "The exact name of the generator plugin. Do NOT include folder paths or file extensions (like .fst)."
        }
      },
      required: [
        "plugin"
      ]
    }
  },
  {
    name: "remove_channels",
    description: "Removes one or more channels from the Channel Rack. DESTRUCTIVE: if the matched channel's display name differs from its actual plugin (e.g. a channel named 'Sytrus' that is actually running Patcher), confirm with the user which channel they mean before removing — call list_channel_names first to check, and state both the name and plugin in your confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        }
      },
      required: [
        "target_channels"
      ]
    }
  },
  {
    name: "route_channels_to_mixer",
    description: "Routes one or more channels to a specified mixer track (useful for bus routing).",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected') for source channels."
        },
        "mixer_track_target": {
          type: "string",
          description: "The name or 0-based index of the destination mixer track (Master = 0, Insert 1 = 1)."
        }
      },
      required: [
        "target_channels",
        "mixer_track_target"
      ]
    }
  },
  {
    name: "get_channel_volumes",
    description: "Returns the current volume of one or more channels in normalized, percentage and dB form. Use this before relative volume changes: - 'reduce by X dB' → get volume_db, calculate target_db = current_db - X, call set_channels_volume_db - 'reduce by X%' → get volume_percent, calculate new_percent = current_percent * (1 - X/100), convert to normalized (new_percent / 100), call set_channels_volume",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        }
      },
      required: [
        "target_channels"
      ]
    }
  },
  {
    name: "set_channels_volume_db",
    description: "Sets volume for one or more channels in the Channel Rack using decibels (dB). Channel Rack volume maxes out at 0dB (unity, normalized 1.0). Accepts either a single dB value for all channels, or a per-channel mapping. For relative changes, call get_channel_volumes first, calculate each target, then pass a mapping. Never interpret 'reduce by X dB' as 'set to X dB'.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected'). Pass 'mapping' to use per-channel values via volume_db."
        },
        "volume_db": {
          type: "string",
          description: "Either a single dB value (e.g. '-10') applied to all target_channels, or a JSON mapping of channel→dB (e.g. '{'1': -5.0, '2': -3.0}') for per-channel targets. Max is 0dB (unity). Use mapping for relative changes across channels with different starting volumes."
        }
      },
      required: [
        "target_channels",
        "volume_db"
      ]
    }
  },
  {
    name: "set_channels_volume",
    description: "Sets the volume for one or more channels in the Channel Rack as a normalized value. Accepts either a single normalized value for all channels, or a per-channel mapping. For relative % changes, call get_channel_volumes first, calculate each target normalized value, then pass a mapping. For dB changes use set_channels_volume_db.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected'). Pass 'mapping' to use per-channel values via volume."
        },
        "volume": {
          type: "string",
          description: "Either a single normalized value (e.g. '0.8') applied to all target_channels, or a JSON mapping of channel→normalized (e.g. '{'1': 0.7, '2': 0.9}') for per-channel targets. 1.0 = unity (0dB). 0.0 = silence."
        }
      },
      required: [
        "target_channels",
        "volume"
      ]
    }
  },
  {
    name: "set_channels_pan",
    description: "Sets the stereo pan for one or more channels in the Channel Rack. Accepts either a single pan value for all target_channels, or a per-channel mapping.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected'). Ignored when 'pan' is a JSON mapping."
        },
        "pan": {
          type: "string",
          description: "Either a single pan value (e.g. '-0.5') applied to all target_channels, or a JSON mapping of channel to pan like {'1': -0.5, '2': 0.3} for per-channel pan. -1.0 is full left, 1.0 is full right, 0.0 is center."
        }
      },
      required: [
        "target_channels",
        "pan"
      ]
    }
  },
  {
    name: "set_channels_colour",
    description: "Sets the color for one or more channels in the Channel Rack. Accepts either a single colour for all target_channels, or a per-channel mapping. The default channel colour is #5C656A",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected'). Ignored when 'colour' is a JSON mapping."
        },
        "colour": {
          type: "string",
          description: "Either a single colour (name like 'red' or hex like '#FF0000') applied to all target_channels, or a JSON mapping of channel to colour like {'1': 'red', '2': 'blue'} for per-channel colours."
        }
      },
      required: [
        "target_channels",
        "colour"
      ]
    }
  },
  {
    name: "mute_channels",
    description: "Mutes, unmutes, or toggles the mute state of one or more channels.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        },
        "muted": {
          type: "integer",
          description: "1 to mute, 0 to unmute, -1 to toggle."
        }
      },
      required: [
        "target_channels",
        "muted"
      ]
    }
  },
  {
    name: "solo_channels",
    description: "Solos, unsolos, or toggles the solo state of one or more channels.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        },
        "value": {
          type: "integer",
          description: "1 to solo, 0 to unsolo, -1 to toggle."
        }
      },
      required: [
        "target_channels",
        "value"
      ]
    }
  },
  {
    name: "set_step_sequencer_step",
    description: "Sets a single step in the step sequencer for one or more channels.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        },
        "step_number": {
          type: "integer",
          description: "Step position (1-16 for a standard pattern)."
        },
        "value": {
          type: "integer",
          description: "1 to activate the step, 0 to deactivate."
        }
      },
      required: [
        "target_channels",
        "step_number",
        "value"
      ]
    }
  },
  {
    name: "set_step_sequencer_pattern",
    description: "Sets a 16-step pattern for one or more channels. Can also clear a pattern (all 0s). For vague requests like 'add a beat', call once per channel with a distinct, musically sensible pattern per role — never the same pattern for 'all' unless asked.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channels": {
          type: "string",
          description: "Comma-separated list of 1-based visual indices, names, or keywords ('all', 'selected')."
        },
        pattern: {
          type: "string",
          description: "16-character string of 1s and 0s (e.g. '1000100010001000')."
        }
      },
      required: [
        "target_channels",
        "pattern"
      ]
    }
  },
  {
    name: "set_mixer_tracks_pan",
    description: "Sets stereo pan for one or more mixer tracks. Accepts either a single pan value for all target_tracks, or a per-track mapping.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). For numbers: Master is 0. Inserts match visual numbers (Insert 4 = 4). DO NOT subtract 1. Ignored when 'pan' is a JSON mapping."
        },
        "pan": {
          type: "string",
          description: "Either a single pan value (e.g. '-0.5') applied to all target_tracks, or a JSON mapping of track to pan like {'1': -0.5, '2': 0.3} for per-track pan. -1.0 is full left, 1.0 is full right, 0.0 is center."
        }
      },
      required: [
        "target_tracks",
        "pan"
      ]
    }
  },
  {
    name: "get_mixer_tracks_volume",
    description: "Returns the current volume of one or more mixer tracks in normalized, percentage and dB form. Use this before relative volume changes: - 'reduce by X dB' → get volume_db, calculate target_db = current_db - X, call set_mixer_tracks_volume_db - 'reduce by X%' → get volume_percent, calculate new_percent = current_percent * (1 - X/100), call set_mixer_tracks_volume_percent with the result.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). Master is 0. Inserts match visual numbers. DO NOT subtract 1."
        }
      },
      required: [
        "target_tracks"
      ]
    }
  },
  {
    name: "set_mixer_tracks_volume_db",
    description: "Sets volume level for specified mixer tracks using decibels (dB). Accepts either a single dB value for all tracks, or a per-track mapping. This sets ABSOLUTE dB values. For relative changes ('reduce by 5dB'), call get_mixer_track_volumes first, calculate each target, then pass a mapping.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). For numbers: Master is 0. Inserts match visual numbers (Insert 4 = 4). DO NOT subtract 1. Pass 'mapping' to use per-track values via volume_db."
        },
        "volume_db": {
          type: "string",
          description: "Either a single dB value (e.g. '-10') applied to all target_tracks, or a JSON mapping of track→dB (e.g. '{'1': -5.0, '2': -2.0, '3': -2.0}') for per-track targets. Use mapping for relative changes across tracks with different starting volumes."
        }
      },
      required: [
        "target_tracks",
        "volume_db"
      ]
    }
  },
  {
    name: "set_mixer_tracks_volume_percent",
    description: "Sets volume level for specified mixer tracks as a percentage. 100% = unity (0dB, normalized 0.8). 125% = maximum (+5.6dB, normalized 1.0). Accepts either a single percentage for all tracks, or a per-track mapping. This sets ABSOLUTE percentages. For relative changes, call get_mixer_tracks_volume first, calculate each target, then pass a mapping.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). For numbers: Master is 0. Inserts match visual numbers (Insert 4 = 4). DO NOT subtract 1. Pass 'mapping' to use per-track values via percent."
        },
        "percent": {
          type: "string",
          description: "Either a single percentage (e.g. '80') applied to all target_tracks, or a JSON mapping of track→percent (e.g. '{'1': 70.0, '2'': 80.0}') for per-track targets. 100% = unity (0dB). 125% = max. 0% = silence."
        }
      },
      required: [
        "target_tracks",
        "percent"
      ]
    }
  },
  {
    name: "rename_mixer_tracks",
    description: "Renames one or multiple mixer tracks in a single call. If the user asks you to choose names (e.g. 'rename after instruments', 'rename randomly'), generate them yourself and call this tool directly.",
    inputSchema: {
      type: "object",
      properties: {
        "track_mapping": {
          type: "string",
          description: "Dictionary mapping tracks to names. Master is '0'. Inserts match visual numbers (e.g. '4'). DO NOT subtract 1."
        }
      },
      required: [
        "track_mapping"
      ]
    }
  },
  {
    name: "add_effect",
    description: "Add an effect plugin to mixer track slot(s). NEVER guess the plugin name — always call get_browser_names first.",
    inputSchema: {
      type: "object",
      properties: {
        "plugin": {
          type: "string",
          description: "The exact plugin name to add. First call getBrowserNames with path 'Plugin database' (fullRecursive=1) to get valid names. Pass only the base name (e.g., 'Fruity Compressor')."
        },
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of tracks. Master is 0. Inserts match their visual numbers (Insert 4 = 4). DO NOT subtract 1."
        },
        "slot_number": {
          type: "integer",
          description: "The visual mixer slot number (1 to 10). DO NOT subtract 1."
        }
      },
      required: [
        "plugin",
        "target_tracks",
        "slot_number"
      ]
    }
  },
  {
    name: "remove_effect",
    description: "Remove effects from mixer track slot(s). This cannot be undone via script — the effect and its settings are lost.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of tracks. Master is 0. Inserts match their visual numbers (Insert 4 = 4). DO NOT subtract 1."
        },
        "slot_numbers": {
          type: "string",
          description: "Comma-separated visual slot numbers to clear (1–10), or 'all' to clear all 10 slots."
        }
      },
      required: [
        "target_tracks",
        "slot_numbers"
      ]
    }
  },
  {
    name: "set_mixer_tracks_colour",
    description: "Sets the color of one or more mixer tracks. Accepts either a single colour for all target_tracks, or a per-track mapping. The default mixer track colour is #636C71",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). Master is 0. Inserts match visual numbers. DO NOT subtract 1. Ignored when 'colour' is a JSON mapping."
        },
        "colour": {
          type: "string",
          description: "Either a single colour (name like 'red' or hex like '#FF0000') applied to all target_tracks, or a JSON mapping of track→colour (e.g. '{'1': 'red', '2': 'blue'}') for per-track colours."
        }
      },
      required: [
        "target_tracks",
        "colour"
      ]
    }
  },
  {
    name: "mute_mixer_tracks",
    description: "Mutes, unmutes, or toggles the mute state of one or more mixer tracks.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). Master is 0. Inserts match visual numbers. DO NOT subtract 1."
        },
        "muted": {
          type: "integer",
          description: "1 to mute, 0 to unmute, -1 to toggle."
        }
      },
      required: [
        "target_tracks",
        "muted"
      ]
    }
  },
  {
    name: "solo_mixer_tracks",
    description: "Solos or unsolos one or more mixer tracks.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of track numbers, names, or keywords ('all', 'all_inserts', 'master', 'selected'). Master is 0. Inserts match visual numbers. DO NOT subtract 1."
        },
        "value": {
          type: "integer",
          description: "1 to solo, 0 to unsolo, -1 to toggle."
        }
      },
      required: [
        "target_tracks",
        "value"
      ]
    }
  },
  {
    name: "reset_mixer_tracks",
    description: "Resets one or multiple mixer tracks to their default state. This resets volume to unity (0dB), pan to center, clears custom names, removes all effect plugins, clears all send routing to other tracks, and resets colours. This can be used as a substitution for deletion if the user agrees. Deletion is possible in FL Studio but you cannot do it.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of tracks to reset. Master is 0. Inserts match visual numbers (Insert 15 = 15). 'all' or 'selected' also valid."
        }
      },
      required: [
        "target_tracks"
      ]
    }
  },
  {
    name: "get_mixer_routing",
    description: "Returns the full send/receive routing matrix for all active mixer tracks. Shows which tracks are sending to which destinations and at what level. Call this before setting up or modifying mixer routing.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "set_mixer_routing",
    description: "Sets up or removes a send from one mixer track to another. Use this to create send/return effects chains, group routing, or sidechain setups. To clear ALL sends from one or multiple track at once, use reset_mixer_routing instead. Call get_mixer_routing first to understand existing routing before making changes.",
    inputSchema: {
      type: "object",
      properties: {
        "source_track": {
          type: "string",
          description: "The source mixer track. Master is 0. Inserts match visual numbers. DO NOT subtract 1."
        },
        "dest_track": {
          type: "string",
          description: "The destination mixer track to send to. Master is 0. Inserts match visual numbers. DO NOT subtract 1."
        },
        "active": {
          type: "integer",
          description: "1 to enable the send, 0 to disable it."
        },
        "level": {
          type: "number",
          description: "Send level as a normalized value (0.0 to 1.0). Default is 1.0 (full)."
        }
      },
      required: [
        "source_track",
        "dest_track",
        "active",
        "level"
      ]
    }
  },
  {
    name: "reset_mixer_routing",
    description: "Removes ALL send routing from one or more mixer tracks in a single call — accepts 'all', a list, or 'selected'. Restores the default send to Master after clearing. For setting up a single send, use set_mixer_routing instead.",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of tracks to reset. Master is 0. Inserts match visual numbers (Insert 15 = 15). 'all' or 'selected' also valid."
        }
      },
      required: [
        "target_tracks"
      ]
    }
  },
  {
    name: "open_piano_roll_for_channel",
    description: "Opens the Piano Roll for a specific channel. Deselects all channels first, selects only the target channel exclusively, closes the Piano Roll if already open, then reopens it — ensuring the correct channel is always loaded even if the Piano Roll was already open on another channel.",
    inputSchema: {
      type: "object",
      properties: {
        "target_channel": {
          type: "string",
          description: "1-based visual index or name of the channel to open the Piano Roll for."
        }
      },
      required: [
        "target_channel"
      ]
    }
  },
  {
    name: "quantize_channel",
    description: "Quickly quantizes notes of the specified channel.",
    inputSchema: {
      type: "object",
      properties: {
        "channel_number": {
          type: "integer",
          description: "1-based visual index of the channel."
        }
      },
      required: [
        "channel_number"
      ]
    }
  },
  {
    name: "get_playlist_track_names",
    description: "Returns a numbered list of all current Playlist track names. Use this before renaming to find the correct track index.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  },
  {
    name: "rename_playlist_tracks",
    description: "Renames one or multiple playlist tracks in a single call. If the user asks you to choose names (e.g. 'rename after animals'), generate them yourself and call this tool directly.",
    inputSchema: {
      type: "object",
      properties: {
        "track_mapping": {
          type: "string",
          description: "Dictionary mapping track numbers to names. Playlist tracks are 1-based (e.g., '1': 'Vocals'). DO NOT subtract 1."
        }
      },
      required: [
        "track_mapping"
      ]
    }
  },
  {
    name: "set_playlist_tracks_colour",
    description: "Sets the color of one or more playlist tracks. Accepts either a single colour for all target_tracks, or a per-track mapping. The default playlist track colour is #485156",
    inputSchema: {
      type: "object",
      properties: {
        "target_tracks": {
          type: "string",
          description: "Comma-separated list of 1-based playlist track numbers (e.g. '1', '2,3,5'). DO NOT subtract 1. Ignored when 'colour' is a JSON mapping."
        },
        "colour": {
          type: "string",
          description: "Either a single colour (name like 'red' or hex like '#FF0000') applied to all target_tracks, or a JSON mapping of track to colour like {'1': 'red', '2': 'blue'} for per-track colours."
        }
      },
      required: [
        "target_tracks",
        "colour"
      ]
    }
  },
  {
    name: "get_plugin_parameter_list",
    description: "Lists all parameters for a specific plugin.",
    inputSchema: {
      type: "object",
      properties: {
        "target": {
          type: "string",
          description: "Channel (1-based index or name) or Mixer Track (Master=0, Inserts=1+)"
        },
        "slot_number": {
          type: "integer",
          description: "Visual mixer slot (1-10) for effects, or -1 for channel generators."
        }
      },
      required: [
        "target",
        "slot_number"
      ]
    }
  },
  {
    name: "get_plugin_parameter_value",
    description: "Gets the current value of a plugin parameter.",
    inputSchema: {
      type: "object",
      properties: {
        "target": {
          type: "string",
          description: "Channel (1-based index or name) or Mixer Track (Master=0, Inserts=1+)"
        },
        "param_identifier": {
          type: "string",
          description: "The 1-based visual index (e.g., '1', '6') or exact name of the parameter."
        },
        "slot_number": {
          type: "integer",
          description: "Visual mixer slot (1-10) for effects, or -1 for channel generators."
        }
      },
      required: [
        "target",
        "param_identifier",
        "slot_number"
      ]
    }
  },
  {
    name: "set_plugin_parameter_value",
    description: "Sets the value of a plugin parameter.",
    inputSchema: {
      type: "object",
      properties: {
        "target": {
          type: "string",
          description: "Channel (1-based index or name) or Mixer Track (Master=0, Inserts=1+)"
        },
        "param_identifier": {
          type: "string",
          description: "The 1-based visual index (e.g., '1', '6') or exact name of the parameter."
        },
        "value": {
          type: "number",
          description: "Desired normalized value (0.0 to 1.0)."
        },
        "slot_number": {
          type: "integer",
          description: "Visual mixer slot (1-10) for effects, or -1 for channel generators."
        }
      },
      required: [
        "target",
        "param_identifier",
        "value",
        "slot_number"
      ]
    }
  },
  {
    name: "save_piano_roll_script",
    description: "Use this tool to save Piano Roll scripts.",
    inputSchema: {
      type: "object",
      properties: {
        "script_name": {
          type: "string",
          description: "The filename to save as (e.g., 'TransposeScript')."
        },
        "source": {
          type: "string",
          description: "The full Python code block for the script."
        }
      },
      required: [
        "script_name",
        "source"
      ]
    }
  },
  {
    name: "run_piano_roll_script",
    description: "Runs a Piano Roll script. Opens the Piano Roll first if it isn't already visible. Suggest this tool when the previous interaction saw a piano roll script being written.",
    inputSchema: {
      type: "object",
      properties: {
        "source": {
          type: "string",
          description: "The full Python code block for the script."
        }
      },
      required: [
        "source"
      ]
    }
  }
];

export const CATALOG_NAMES: ReadonlySet<string> = new Set(CATALOG_SEED.map((t) => t.name));

// ─── Domain tools ─────────────────────────────────────────────────────────────
// Composite tools above the catalog. Every handler supports dry_run, read-back
// and journaling. Names and schemas here are the only source the planner sees.

export interface DomainToolDef {
  readonly name: string;
  readonly description: string;
  readonly destructive: boolean;
  readonly schema: Record<string, unknown>;
}

const obj = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({ type: 'object', properties, required, additionalProperties: false });

const str = (description: string): Record<string, unknown> => ({ type: 'string', description });
const bool = (description: string): Record<string, unknown> => ({ type: 'boolean', description });
const num = (description: string, minimum?: number, maximum?: number): Record<string, unknown> => ({
  type: 'number',
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const int = (description: string, minimum?: number, maximum?: number): Record<string, unknown> => ({
  type: 'integer',
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const DRY = bool('Только показать план, ничего не менять в проекте.');

export const ROLE_NAMES = ['kick', 'snare', 'hats', 'perc', 'bass', 'lead', 'pad'] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

const NOTE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pitch', 'start', 'length'],
  properties: {
    pitch: { type: ['integer', 'string'], description: 'Нота: номер FL (48 = C4) или имя вроде "C4", "F#3".' },
    start: num('Начало в долях (1 = четверть, 0 = начало).', 0),
    length: num('Длина в долях (1 = четверть).', 0.01),
    velocity: num('Скорость 1…127 (или 0…1). Чем больше, тем громче.', 0, 127),
    slide: bool('Слайд-нота (808 глиссандо).'),
  },
};

export const DOMAIN_TOOLS: readonly DomainToolDef[] = [
  {
    name: 'project_snapshot',
    description:
      'Снимок проекта: темп, каналы, плагины, уровни, панорама, роутинг, паттерны. Вызывай до правок; пишется в журнал.',
    destructive: false,
    schema: obj({ label: str('Метка снимка.'), dry_run: DRY }),
  },
  {
    name: 'instrument_inventory',
    description:
      'Сканирует браузер FL (Plugin database, глубже всех папок) и возвращает доступные генераторы и эффекты по категориям.',
    destructive: false,
    schema: obj({ refresh: bool('Игнорировать кэш и просканировать заново.'), dry_run: DRY }),
  },
  {
    name: 'project_scaffold',
    description:
      'Вспомогательный быстрый каркас каналов/шин по стилю (процедурный). Для уникальных мелодий и битов предпочитай авторскую композицию через instrument_add + chord_progression + pattern_write + bassline_write + drum_pattern (или перезаписывай партии после каркаса).',
    destructive: false,
    schema: obj(
      {
        styleId: str('Идентификатор стиля.'),
        seed: int('Детерминированный seed генерации.'),
        bpm: num('Темп в BPM (иначе середина диапазона стиля).', 40, 300),
        key: str('Тональность (например Am) — переопределить выбор стиля.'),
        force: bool('Перезаписать ноты даже для уже существующих каналов.'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'instrument_add',
    description:
      'Добавляет инструмент по точному или нечёткому имени из браузера (поддерживаются любые кастомные VST/VST3/CLAP и штатные генераторы) или по роли, переименовывает, красит и роутит на микшер.',
    destructive: false,
    schema: obj(
      {
        role: { type: 'string', enum: [...ROLE_NAMES], description: 'Роль канала.' },
        plugin: str('Имя генератора (штатный или кастомный VST/VST3/CLAP из инвентаря).'),
        name: str('Имя канала (по умолчанию — имя роли или имя плагина).'),
        colour: str('Цвет канала (#RRGGBB или имя).'),
        track: int('Микшерная дорожка для маршрутизации (0 = Master, 1+ = вставка).', 0),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'effect_add',
    description:
      'Подключает эффект-плагин (штатный или кастомный VST/VST3/CLAP) к каналу или микшерной дорожке, выбирает свободный слот, настраивает параметры (params или пресет под роль) и возвращает список ручек.',
    destructive: false,
    schema: obj(
      {
        plugin: str('Имя эффекта (точное или частичное, например "FabFilter Pro-Q 3", "Valhalla", "Soft Clipper").'),
        target: { type: ['integer', 'string'], description: 'Канал (имя или роль) или микшерная дорожка (0 = Master, 1+ = Insert).' },
        slot: int('Слот 1…10 (если не указан — первый свободный слот).', 1, 10),
        params: {
          type: 'object',
          description: 'Необязательные параметры эффекта { "имя параметра": 0..1 } (если не заданы, для штатных FX применяется автопресет под роль).',
          additionalProperties: { type: 'number', minimum: 0, maximum: 1 },
        },
        inspect_params: bool('Прочитать список параметров плагина сразу после подключения (по умолчанию да).'),
        dry_run: DRY,
      },
      ['plugin', 'target'],
    ),
  },
  {
    name: 'pattern_read',
    description:
      'Читает текущие ноты в Piano Roll указанного канала (только чтение). Используй перед редактированием существующих мелодий и ударных.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя или 1-based номер.' },
        limit: int('Максимум нот для возврата (по умолчанию 120).', 1, 1000),
        dry_run: DRY,
      },
      ['channel'],
    ),
  },
  {
    name: 'pattern_write',
    description:
      'Пишет ноты в паттерн канала через piano roll script. Всегда открывает piano roll канала, проверяет канал, режим replace идемпотентен.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя или 1-based номер.' },
        notes: { type: 'array', description: 'Ноты.', items: NOTE_SCHEMA, maxItems: 4000 },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (по умолчанию) или append.' },
        pattern: str('Метка паттерна для журнала.'),
        script_name: str('Имя сохраняемого скрипта.'),
        humanize: num('Живая гуманизация тайминга и velocity (0..1).', 0, 1),
        dry_run: DRY,
      },
      ['channel', 'notes'],
    ),
  },
  {
    name: 'clip_place',
    description:
      'Ставит клип паттерна в плейлист: выбор канала, piano roll, Copy, фокус плейлиста на такте, Paste. Сначала читает дорожки плейлиста.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал, чей паттерн копируется.' },
        bar: int('Такт плейлиста (1 = первый).', 0),
        track: int('Номер дорожки плейлиста (1-based).', 1),
        dry_run: DRY,
      },
      ['channel'],
    ),
  },
  {
    name: 'mix_apply',
    description:
      'Батч микса по стилю: уровни, панорама, шины, сайды kick→bass, EQ/компрессор/клиппер из доступных эффектов. Сначала снапшот и read-back.',
    destructive: false,
    schema: obj(
      {
        styleId: str('Стиль с профилем микса.'),
        levels: { type: 'object', description: 'Переопределения уровней в dB по ролям.', additionalProperties: { type: 'number' } },
        chains: bool('Ставить цепи эффектов стиля (по умолчанию да).'),
        sidechain: bool('Сайдчейн kick→bass (по умолчанию да).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'mix_verify',
    description:
      'Отчёт до/после по миксу: read-back уровней/роутинга и, если доступен рендер, LUFS/пики. FL должен быть закрыт для рендера.',
    destructive: false,
    schema: obj({ render: bool('Сделать пробный рендер и измерить LUFS/пик.'), dry_run: DRY }),
  },
  {
    name: 'render',
    description:
      'Экспорт WAV через FL64.exe /R /Ewav /O<папка>. Отказывается, если FL запущен. Проверяет появившийся файл.',
    destructive: false,
    schema: obj(
      {
        project: str('Путь к .flp (иначе FLAI_PROJECT).'),
        dir: str('Папка экспорта (иначе <папка проекта>/rendered).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'plugin_inspect',
    description:
      'Читает список параметров генератора (slot=-1) или эффекта (slot=1..10) с опциональной фильтрацией и чтением текущих нормализованных значений.',
    destructive: false,
    schema: obj(
      {
        target: { type: ['integer', 'string'], description: 'Канал (имя/номер) или микшерная дорожка (0=Master, 1+=Insert).' },
        slot: int('Слот эффекта 1…10; -1 для генератора (по умолчанию -1).', -1, 10),
        filter: str('Фильтр по части имени параметра (например "cutoff" или "mix").'),
        read_values: bool('Прочитать текущие значения первых подходящих параметров.'),
        dry_run: DRY,
      },
      ['target'],
    ),
  },
  {
    name: 'plugin_set',
    description: 'Ставит параметр плагина по имени параметра (не индексу) с read-back до/после и проверкой.',
    destructive: false,
    schema: obj(
      {
        target: { type: ['integer', 'string'], description: 'Канал или микшерная дорожка.' },
        param: str('Точное или частичное имя параметра.'),
        value: num('Нормализованное значение 0…1.', 0, 1),
        slot: int('Слот эффекта 1…10; -1 для генератора.', -1, 10),
        dry_run: DRY,
      },
      ['target', 'param', 'value'],
    ),
  },
  {
    name: 'plugin_tweak',
    description:
      'Пакетно крутит несколько параметров одного плагина (генератора или VST-эффекта) по именам с проверкой read-back.',
    destructive: false,
    schema: obj(
      {
        target: { type: ['integer', 'string'], description: 'Канал или микшерная дорожка.' },
        slot: int('Слот эффекта 1…10; -1 для генератора (по умолчанию -1).', -1, 10),
        params: {
          type: 'object',
          description: 'Словарь { "имя параметра": значение 0..1 }.',
          additionalProperties: { type: 'number', minimum: 0, maximum: 1 },
        },
        dry_run: DRY,
      },
      ['target', 'params'],
    ),
  },
  {
    name: 'pattern_transform',
    description:
      'Трансформирует существующие ноты канала в Piano Roll (транспозиция, гуманизация, ускорение x2, замедление /2, масштаб громкости, квантизация).',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя или 1-based номер.' },
        action: {
          type: 'string',
          enum: ['transpose', 'humanize', 'double_time', 'half_time', 'velocity_scale', 'quantize'],
          description: 'Преобразование паттерна.',
        },
        semitones: int('Сдвиг в полутонах для transpose (например +12 или -2).', -48, 48),
        amount: num('Интенсивность 0…1 для humanize (по умолчанию 0.25).', 0, 1),
        scale: num('Множитель громкости для velocity_scale (например 0.85 или 1.2).', 0.1, 3),
        dry_run: DRY,
      },
      ['channel', 'action'],
    ),
  },
  {
    name: 'mixer_organize',
    description:
      'Разводит все каналы Channel Rack по отдельным Insert-дорожкам, переименовывает, красит, при необходимости создаёт шины Drums/Music и ставит лимитер на Master.',
    destructive: false,
    schema: obj(
      {
        buses: bool('Создать шины FLAI Drums (21) и FLAI Music (22) (по умолчанию да).'),
        master_limiter: bool('Добавить Fruity Limiter в свободный слот Master, если его нет.'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'web_search',
    description:
      'Поиск в интернете (DuckDuckGo): референсные BPM/тональности артистов, приёмы сведения, настройки VST, аккордовые прогрессии.',
    destructive: false,
    schema: obj(
      {
        query: str('Поисковый запрос.'),
        limit: int('Количество результатов (1…10, по умолчанию 5).', 1, 10),
        dry_run: DRY,
      },
      ['query'],
    ),
  },
  {
    name: 'skills_list',
    description: 'Список доступных встроенных и пользовательских скиллов (гайдов продюсера) FLAI.',
    destructive: false,
    schema: obj({ dry_run: DRY }),
  },
  {
    name: 'skill_read',
    description: 'Читает полную инструкцию скилла (SKILL.md) по его имени.',
    destructive: false,
    schema: obj({ name: str('Имя скилла (например mixing-mastering).'), dry_run: DRY }, ['name']),
  },
  {
    name: 'skill_install',
    description:
      'Устанавливает новый пользовательский скилл из HTTPS-ссылки или создаёт его по тексту инструкции.',
    destructive: false,
    schema: obj(
      {
        name: str('Имя скилла латиницей (slug, например uk-drill-mix).'),
        description: str('Краткое описание, когда использовать скилл.'),
        content: str('Текст инструкции в Markdown (если не указан url).'),
        url: str('HTTPS-ссылка на raw SKILL.md.'),
        dry_run: DRY,
      },
      ['name'],
    ),
  },
  {
    name: 'automation_write',
    description:
      'Огибающая параметров нот (velocity/pan/fcut/fres/pitchofs) по долям. Для параметров плагинов возвращает документированный фолбэк.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя или номер.' },
        parameter: { type: 'string', enum: ['velocity', 'pan', 'fcut', 'fres', 'pitchofs'], description: 'Параметр нот.' },
        points: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['beat', 'value'],
            properties: { beat: num('Доля от начала паттерна.', 0), value: num('Значение параметра в его шкале.') },
          },
        },
        dry_run: DRY,
      },
      ['channel', 'parameter', 'points'],
    ),
  },
  {
    name: 'transport',
    description:
      'Транспорт: play, stop, toggle, rewind, copy, paste, focus_playlist. Copy/paste идут через transport.globalTransport в piano roll context.',
    destructive: false,
    schema: obj(
      {
        action: {
          type: 'string',
          enum: ['play', 'stop', 'toggle', 'rewind', 'copy', 'paste', 'focus_playlist'],
          description: 'Действие транспорта.',
        },
        value: num('Необязательное значение (например уровень).'),
        dry_run: DRY,
      },
      ['action'],
    ),
  },
  {
    name: 'ab_variant',
    description: 'Вариант B: новый детерминированный seed (опционально сразу переписать паттерн канала).',
    destructive: false,
    schema: obj(
      {
        styleId: str('Стиль.'),
        channel: { type: ['integer', 'string'], description: 'Канал для немедленной перезаписи.' },
        seed: int('Исходный seed.'),
        apply: bool('Сразу записать вариант в паттерн.'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'chord_progression',
    description:
      'Генерирует и записывает аккордовую прогрессию в Piano Roll канала (римские цифры вроде ["i","VI","III","VII"] или имена вроде ["Am7","Fmaj7","C","G"]).',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя или 1-based номер.' },
        key: str('Тональность (например Am, C, F#m).'),
        progression: {
          type: 'array',
          description: 'Аккорды (римские ступени или имена аккордов).',
          minItems: 1,
          maxItems: 16,
          items: str('Аккорд (например "i", "VI", "Am7", "Fmaj7").'),
        },
        bars: int('Длина прогрессии в тактах (по умолчанию = числу аккордов, до 64).', 1, 64),
        voicing: {
          type: 'string',
          enum: ['block', 'arpeggio', 'pad', 'staccato', 'strum'],
          description: 'Фактура аккордов (по умолчанию block).',
        },
        octave: int('Базовая октава (по умолчанию 4).', 2, 6),
        velocity: int('Громкость нот 1…127 (по умолчанию 88).', 1, 127),
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (по умолчанию) или append.' },
        dry_run: DRY,
      },
      ['channel', 'key', 'progression'],
    ),
  },
  {
    name: 'drum_pattern',
    description:
      'Генерирует и записывает жанровую партию ударных (kick, snare, hats, perc, clap) с роллами хэтов, ghost-нотами и свингом.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал ударных: имя или 1-based номер.' },
        role: { type: 'string', enum: ['kick', 'snare', 'hats', 'perc', 'clap'], description: 'Роль ударных.' },
        style: {
          type: 'string',
          enum: ['trap', 'drill', 'rage', 'phonk', 'boom_bap', 'house', 'techno', 'detroit', 'pluggnb', 'lofi'],
          description: 'Жанр партии (по умолчанию trap).',
        },
        bars: int('Количество тактов (по умолчанию 4, до 64).', 1, 64),
        rolls: bool('Добавить 32-е/триольные роллы (особенно для хэтов).'),
        ghost_notes: bool('Добавить тихие ghost-ноты (особенно для snare/perc).'),
        swing: num('Свинг 50…75% (по умолчанию 54).', 50, 75),
        humanize: num('Живая гуманизация тайминга и динамики (0..1).', 0, 1),
        drop_gap: bool('Сделать паузу-срез в последних 2 долях перед дропом.'),
        seed: int('Seed детерминированности.'),
        dry_run: DRY,
      },
      ['channel', 'role'],
    ),
  },
  {
    name: 'bassline_write',
    description:
      'Пишет 808/sub басовую линию по тональности и корням аккордов со слайд-нотами FL Studio (глиссандо).',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал баса/808: имя или 1-based номер.' },
        key: str('Тональность (например Am, Fm, C).'),
        roots: {
          type: 'array',
          description: 'Последовательность корневых нот по тактам (например ["A","F","C","G"]).',
          items: str('Нота (например "A", "F#", "Bb").'),
        },
        style: {
          type: 'string',
          enum: ['trap', 'drill', 'rage', 'phonk', 'house', 'boom_bap', 'detroit', 'pluggnb'],
          description: 'Стиль грува баса (по умолчанию trap).',
        },
        bars: int('Количество тактов (по умолчанию 4, до 64).', 1, 64),
        slides: bool('Добавлять слайд-ноты FL Studio (по умолчанию да для trap/drill/rage/phonk).'),
        octave: int('Октава баса (по умолчанию 3, для 808).', 1, 5),
        humanize: num('Живая гуманизация тайминга и velocity (0..1).', 0, 1),
        drop_gap: bool('Сделать паузу баса в последних 2 долях перед дропом.'),
        seed: int('Seed детерминированности.'),
        dry_run: DRY,
      },
      ['channel', 'key'],
    ),
  },
  {
    name: 'send_setup',
    description:
      'Создаёт send/return-канал (например Reverb или Delay), вешает эффект (включая VST) и направляет туда указанные каналы или дорожки.',
    destructive: false,
    schema: obj(
      {
        sources: {
          type: 'array',
          minItems: 1,
          description: 'Список источников (имена каналов или номера дорожек микшера).',
          items: { type: ['integer', 'string'] },
        },
        plugin: str('Эффект на send-дорожку (например "ValhallaVintageVerb", "Fruity Reeverb 2", "Fruity Delay 3").'),
        name: str('Имя send-дорожки (по умолчанию — имя эффекта).'),
        send_track: int('Номер send-дорожки (если не указан — выберет свободную 30..40).', 1, 125),
        level: num('Уровень посыла 0…1 (по умолчанию 0.35).', 0, 1),
        dry_run: DRY,
      },
      ['sources', 'plugin'],
    ),
  },
  {
    name: 'track_control',
    description:
      'Управляет громкостью (абсолютно или относительно на delta_db), панорамой, mute и solo по имени канала, роли или номеру микшерной дорожки.',
    destructive: false,
    schema: obj(
      {
        target: { type: ['integer', 'string'], description: 'Имя канала, роль или номер микшерной дорожки (0=Master).' },
        delta_db: num('Относительное изменение громкости в dB (например -3 или +2).', -48, 24),
        volume_db: num('Абсолютная громкость дорожки в dB (-60…+6).', -60, 6),
        pan: num('Панорама -1.0 (лево) … +1.0 (право).', -1, 1),
        mute: bool('Замутить (true) или размутить (false).'),
        solo: bool('Включить (true) или выключить (false) соло.'),
        dry_run: DRY,
      },
      ['target'],
    ),
  },
  {
    name: 'project_audit',
    description:
      'Глубокий аудит проекта: каналы без роутинга на микшер, перегрузы (>0 dB), замученные треки, пустые сэмплеры, отсутствие лимитера на Master и пустые паттерны.',
    destructive: false,
    schema: obj({
      check_notes: bool('Проверить количество нот в Piano Roll для первых каналов (по умолчанию да).'),
      dry_run: DRY,
    }),
  },
  {
    name: 'files_list',
    description: 'Список файлов, загруженных пользователем в чат (фото, аудио WAV/MP3/FLAC, MIDI, тексты), с их file_id и анализом.',
    destructive: false,
    schema: obj({ dry_run: DRY }),
  },
  {
    name: 'midi_import',
    description: 'Парсит загруженный пользователем MIDI-файл (.mid) и сразу записывает ноты (и при желании BPM) в канал Piano Roll.',
    destructive: false,
    schema: obj(
      {
        file_id: str('ID или имя загруженного .mid файла из блока [Прикреплённые файлы].'),
        channel: { type: ['integer', 'string'], description: 'Целевой канал (имя или номер). Если не указан — создаст новый.' },
        plugin: str('Синт для нового канала (например FLEX, Sytrus, 3x Osc).'),
        track_index: int('Индекс дорожки внутри MIDI (0-based, по умолчанию первая дорожка с нотами).', 0, 64),
        set_tempo: bool('Выставить в проекте BPM из MIDI, если он указан в файле.'),
        mode: { type: 'string', enum: ['replace', 'append'], description: 'replace (по умолчанию) или append.' },
        dry_run: DRY,
      },
      ['file_id'],
    ),
  },
  {
    name: 'audio_import',
    description:
      'Импортирует загруженный аудиофайл (вокал, акапеллу, луп, бит, стем WAV/MP3/FLAC/OGG) в FL Studio: кладёт в папку Browser Audio/FLAI, пробует вставить в проект, создаёт и настраивает дорожку микшера с цепью эффектов (EQ + компрессор + реверб/дилей для вокала).',
    destructive: false,
    schema: obj(
      {
        file_id: str('ID или имя загруженного аудиофайла из блока [Прикреплённые файлы].'),
        role: {
          type: 'string',
          enum: ['vocal', 'beat', 'bass', 'drums', 'melody'],
          description: 'Назначение файла (vocal, beat, bass, drums, melody — влияет на имя дорожки и цепь эффектов).',
        },
        name: str('Имя канала/дорожки (например "Lead Vocal", "Beat").'),
        track: int('Дорожка микшера 1..125 (по умолчанию подбирается по роли: 18 для вокала, 19 для минуса).', 1, 125),
        playlist_track: int('Дорожка Playlist 1..500 для автоматической вставки клипа (по умолчанию 1 для вокала, 2 для бита).', 1, 500),
        apply_chain: bool('Повесить и настроить стартовую цепь эффектов на дорожку (по умолчанию да).'),
        drop: bool('Попробовать автоматически бросить файл в окно FL Studio (по умолчанию да).'),
        dry_run: DRY,
      },
      ['file_id'],
    ),
  },
  {
    name: 'window_control',
    description: 'Открывает, закрывает или переключает любую вкладку/окно FL Studio (Mixer, Channel Rack, Playlist, Piano Roll, Browser).',
    destructive: false,
    schema: obj(
      {
        window: {
          type: 'string',
          enum: ['mixer', 'channel_rack', 'playlist', 'piano_roll', 'browser'],
          description: 'Окно/вкладка FL Studio.',
        },
        action: {
          type: 'string',
          enum: ['show', 'hide', 'open', 'close'],
          description: 'Действие с окном (по умолчанию show).',
        },
        dry_run: DRY,
      },
      ['window'],
    ),
  },
  {
    name: 'playlist_organize',
    description: 'Именует и красит дорожки Playlist (например Track 1 = Вокал, Track 2 = Бит, Track 3 = Бас) и при необходимости открывает окно Playlist.',
    destructive: false,
    schema: obj(
      {
        tracks: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          description: 'Список дорожек Playlist (1-based).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['track', 'name'],
            properties: {
              track: int('Номер дорожки Playlist (1-based).', 1, 500),
              name: str('Название дорожки.'),
              colour: str('Цвет (#RRGGBB или имя цвета).'),
            },
          },
        },
        open_playlist: bool('Открыть окно Playlist после оформления (по умолчанию да).'),
        dry_run: DRY,
      },
      ['tracks'],
    ),
  },
  {
    name: 'channel_control',
    description: 'Полное управление каналом в Channel Rack по имени, роли или индексу: переименование, громкость dB, панорама, mute, solo, цвет, маршрут на микшер.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя, роль ("808", "kick") или 1-based номер.' },
        name: str('Новое имя канала.'),
        volume_db: num('Громкость канала в dB (-60…+6).', -60, 6),
        pan: num('Панорама -1.0…+1.0.', -1, 1),
        mute: bool('Замутить (true) или размутить (false).'),
        solo: bool('Включить (true) или выключить (false) соло.'),
        colour: str('Цвет (#RRGGBB или имя).'),
        track: int('Дорожка микшера для маршрутизации (0 = Master, 1+ = Insert).', 0, 125),
        dry_run: DRY,
      },
      ['channel'],
    ),
  },
  {
    name: 'step_sequencer_write',
    description: 'Заполняет шаги Channel Rack Step Sequencer (16 шагов) массивом индексов [0,4,8,12] или строкой вида "x...x...x...x...".',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал: имя, роль или 1-based номер.' },
        steps: {
          type: ['array', 'string'],
          description: 'Индексы активных шагов 0..63 или 16-символьная строка из x/1 и ./0.',
          items: int('Шаг (0-based).', 0, 63),
        },
        dry_run: DRY,
      },
      ['channel', 'steps'],
    ),
  },
  {
    name: 'song_arrange',
    description:
      'Создаёт структуру трека по секциям (Intro, Verse, Hook, Outro): размечает Playlist, и при доступности расширенного MCP создаёт отдельные паттерны на каждую секцию и расставляет маркеры.',
    destructive: false,
    schema: obj(
      {
        styleId: str('Стиль проекта (по умолчанию текущий или первый доступный).'),
        key: str('Тональность (например Am, Fm).'),
        bpm: num('Темп BPM (40…300).', 40, 300),
        sections: {
          type: 'array',
          description: 'Секции вида [["Intro",4],["Verse",8],["Hook",8],["Outro",4]] или объекты {name, bars, track?, pattern?, channel?}.',
          maxItems: 16,
          items: { type: ['array', 'object'] },
        },
        create_patterns: bool('Создавать отдельные паттерны по секциям через pattern_create (по умолчанию да).'),
        add_markers: bool('Добавлять маркеры секций в Playlist (по умолчанию да).'),
        place_clips: bool('Размещать созданные или указанные клипы на дорожках Playlist через playlist_clip_add (по умолчанию да при наличии инструмента).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'harmony_layer',
    description:
      'Читает существующую мелодию канала из Piano Roll и сочиняет второй согласованный слой (counter_melody, pad_chords, octave_double или arp) на целевой канал.',
    destructive: false,
    schema: obj(
      {
        source_channel: { type: ['integer', 'string'], description: 'Исходный канал с мелодией (имя, роль или номер).' },
        target_channel: { type: ['integer', 'string'], description: 'Целевой канал для нового слоя (создаст новый, если нет).' },
        plugin: str('Синт для нового канала (например Sytrus, FLEX, Sakura).'),
        layer_type: {
          type: 'string',
          enum: ['counter_melody', 'pad_chords', 'octave_double', 'arp'],
          description: 'Тип гармонического слоя (по умолчанию counter_melody).',
        },
        octave_shift: int('Сдвиг на октавы (-2…+2).', -2, 2),
        velocity_scale: num('Множитель громкости нот (0.3…1.3, по умолчанию 0.85).', 0.3, 1.3),
        dry_run: DRY,
      },
      ['source_channel'],
    ),
  },
  {
    name: 'vocal_pocket_mix',
    description:
      'Авто-сведение вокала с битом: ставит и настраивает EQ + компрессор на вокал, вырезает карман 1–4 кГц в инструментальных треках и создаёт посылы Reverb/Delay.',
    destructive: false,
    schema: obj(
      {
        vocal_target: { type: ['integer', 'string'], description: 'Дорожка или канал вокала (например "Vocals" или 18).' },
        beat_targets: {
          type: 'array',
          description: 'Дорожки/каналы бита, где вырезать место под вокал (по умолчанию Lead/Pad).',
          items: { type: ['integer', 'string'] },
        },
        reverb_send: bool('Создать Send с Fruity Reeverb 2 для вокала (по умолчанию да).'),
        delay_send: bool('Создать Send с Fruity Delay 3 для вокала (по умолчанию да).'),
        cut_amount: num('Глубина выреза середины на бите 0.04…0.25 (по умолчанию 0.12).', 0.04, 0.25),
        dry_run: DRY,
      },
      ['vocal_target'],
    ),
  },
  {
    name: 'reference_match',
    description:
      'Анализирует спектр (Sub/Low/Mid/High) и динамику (RMS/Peak/Crest) загруженного референсного аудиофайла и мягко подстраивает Master EQ под баланс референса.',
    destructive: false,
    schema: obj(
      {
        file_id: str('ID или имя загруженного референсного WAV/MP3 файла.'),
        apply_eq: bool('Применить корректирующий EQ к Master (по умолчанию да).'),
        dry_run: DRY,
      },
      ['file_id'],
    ),
  },
  {
    name: 'drum_fill',
    description:
      'Читает партию ударных в Piano Roll и добавляет жанровую сбивку / переход (роллы, триоли, ускорение) в конце указанного такта.',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Канал ударных (имя, роль или номер).' },
        style: {
          type: 'string',
          enum: ['trap', 'drill', 'boom_bap', 'house', 'rage', 'phonk', 'lofi'],
          description: 'Жанр сбивки (по умолчанию trap).',
        },
        bar: int('1-based номер такта для сбивки (по умолчанию 4).', 1, 64),
        role: { type: 'string', enum: ['snare', 'hats', 'kick', 'perc'], description: 'Роль ударных (по умолчанию определяется по имени).' },
        dry_run: DRY,
      },
      ['channel'],
    ),
  },
  {
    name: 'effect_remove',
    description: 'Удаляет один или все эффекты (плагины) с указанного слота/дорожки микшера через расширенный нативный мост FL Studio.',
    destructive: true,
    schema: obj(
      {
        track: { type: ['integer', 'string'], description: 'Дорожка микшера: Master, имя канала/дорожки или индекс 0..125.' },
        slot: int('1-based номер слота эффекта 1..10 (если не указано all=true).', 1, 10),
        all: bool('Удалить все эффекты на этой дорожке (по умолчанию false).'),
        dry_run: DRY,
      },
      ['track'],
    ),
  },
  {
    name: 'effect_control',
    description: 'Управляет слотом эффекта микшера: уровень Dry/Wet Mix (0..1 или 0..100%) и Mute/Bypass слота.',
    destructive: false,
    schema: obj(
      {
        track: { type: ['integer', 'string'], description: 'Дорожка микшера: Master, имя канала/дорожки или индекс 0..125.' },
        slot: int('1-based номер слота эффекта 1..10.', 1, 10),
        mix: num('Уровень подмешивания Dry/Wet (0..1 или 0..100%).', 0, 100),
        muted: bool('true = заглушить/байпас слота, false = включить.'),
        dry_run: DRY,
      },
      ['track', 'slot'],
    ),
  },
  {
    name: 'fl_interact',
    description:
      'Полное прямое управление окнами и GUI FL Studio 2026 и любых сторонних VST: горячие клавиши, клики, перетаскивание ручек/слайдеров (drag), ввод текста (type_text), колесо мыши (scroll), фокус окна плагина/вкладки (focus_window), скриншот окна (screenshot), нативный drop аудио/MIDI файла, список окон, Edison и Picker.',
    destructive: false,
    schema: obj(
      {
        action: {
          type: 'string',
          enum: [
            'hotkey',
            'click',
            'drag',
            'type_text',
            'scroll',
            'focus_window',
            'screenshot',
            'drop_file',
            'windows',
            'edison',
            'picker',
            'notify',
          ],
          description: 'Действие: hotkey, click, drag, type_text, scroll, focus_window, screenshot, drop_file, windows, edison, picker или notify.',
        },
        shortcut: str('Комбинация клавиш для action=hotkey (например "Ctrl+B", "Ctrl+Shift+C", "Alt+U", "Space").'),
        x: num('X координата для click/drag/scroll (0..1 от ширины окна или пиксели > 1).', 0, 10000),
        y: num('Y координата для click/drag/scroll (0..1 от высоты окна или пиксели > 1).', 0, 10000),
        x2: num('Конечная X координата для action=drag.', 0, 10000),
        y2: num('Конечная Y координата для action=drag.', 0, 10000),
        steps: int('Плавность drag (шаги 2..40, по умолчанию 10).', 2, 40),
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Кнопка мыши (по умолчанию left).' },
        double_click: bool('Двойной клик (для action=click).'),
        text: str('Текст для ввода в поиск/поле плагина (action=type_text).'),
        delta: int('Прокрутка колеса мыши для action=scroll (+вверх/-вниз, по умолчанию 3).', -50, 50),
        window_query: str('Имя или класс окна для focus_window/screenshot (например "Serum", "FabFilter", "Playlist").'),
        file_path: str('Абсолютный путь к файлу или file_id из uploads для action=drop_file.'),
        channel: int('0-based индекс канала для action=edison.', 0, 999),
        message: str('Текст уведомления для action=notify.'),
        dry_run: DRY,
      },
      ['action'],
    ),
  },
  {
    name: 'vocal_beat_session',
    description:
      'Загружает или находит вокал на дорожке Playlist 1, расставляет битовый паттерн на всю длину вокала на дорожке Playlist 2, сводит вокал с битом (pocket mix + антикликовые фейды), переключает FL Studio в режим Song и сразу включает воспроизведение.',
    destructive: false,
    schema: obj(
      {
        file_id: str('Опциональный ID или имя загруженного аудиофайла вокала (если он ещё не импортирован в проект).'),
        vocal_track: int('1-based дорожка Playlist для вокала (по умолчанию 1).', 1, 500),
        beat_track: int('1-based дорожка Playlist для бита (по умолчанию 2).', 1, 500),
        beat_pattern: int('1-based индекс паттерна бита (по умолчанию активный паттерн).', 1, 999),
        beat_bars: num('Длина одного лупа бита в тактах (1..64, по умолчанию 4 или длина паттерна).', 1, 64),
        total_bars: num('На сколько тактов размножить бит в Playlist (4..128; по умолчанию по длине вокала).', 4, 128),
        vocal_mixer_track: int('Дорожка микшера для вокала (по умолчанию 18).', 1, 125),
        replace_beat_clips: bool('Очистить старые клипы на beat_track перед расстановкой (по умолчанию да).'),
        mix: bool('Сразу сделать vocal_pocket_mix и плавные фейды вокала (по умолчанию да).'),
        auto_play: bool('Переключить Song mode и сразу запустить воспроизведение (по умолчанию да).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'auto_mix_master',
    description:
      'Автоматический баланс громкости всех активных дорожек микшера, 3-полосный канальный EQ, моно-низ/широкие синты, мастер-цепь (EQ2 + Soft Clipper/Limiter) и контроль пиков через mix_meters.',
    destructive: false,
    schema: obj(
      {
        vocal_track: { type: ['integer', 'string'], description: 'Опциональная дорожка вокала для приоритета в миксе.' },
        target_headroom_db: num('Целевой запас по громкости до 0 dB (-12..0, по умолчанию -6).', -12, 0),
        mono_bass: bool('Сузить бас и кик в моно на микшере (по умолчанию да).'),
        master_chain: bool('Добавить и настроить мастер-цепь на Master Track 0 (по умолчанию да).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'live_audio_listen',
    description:
      '«Живые уши» ИИ: записывает короткий фрагмент живого звука FL Studio (WASAPI Loopback) и возвращает Peak/RMS/LUFS, фазовую корреляцию, ширину стерео, 6-полосный спектр и автоматическую диагностику проблем микса (клиппинг, муть в нижней середине, слабое саб-давление, проблемы с фазой).',
    destructive: false,
    schema: obj(
      {
        duration_ms: int('Длительность замера в мс (200..2500, по умолчанию 800).', 200, 2500),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'automation_curve',
    description:
      'Рисует многоточечную кривую автоматизации (фильтр-свип, плавный подъём громкости, сайдчейн-пампинг, реверб-хвост) для любого REC event_id по тактам FL Studio.',
    destructive: false,
    schema: obj(
      {
        event_id: int('FL Studio REC event_id параметра (например, микшера или канала).', 0, 2147483647),
        start_bar: num('Начальный 1-based такт (по умолчанию 1).', 1, 500),
        end_bar: num('Конечный 1-based такт (по умолчанию 5).', 1.25, 500),
        start_val: int('Начальное целое значение события (по умолчанию 0).', -2147483647, 2147483647),
        end_val: int('Конечное целое значение события (по умолчанию 65536).', -2147483647, 2147483647),
        shape: { type: 'string', enum: ['linear', 'exp', 'smooth', 'sidechain'], description: 'Форма кривой (linear, exp, smooth, sidechain).' },
        points: int('Количество точек кривой (2..64, по умолчанию 16).', 2, 64),
        as_clip: bool('Создать настоящий Playlist Automation Clip (TMixVoiceAutomationClip) вместо pattern REC events (по умолчанию true если поддерживается).'),
        dry_run: DRY,
      },
      ['event_id'],
    ),
  },
  {
    name: 'audio_clip_process',
    description:
      'Обработка аудиоклипов и сэмплов: подгонка вокала/лупа под BPM (source_bpm → target_bpm) и сдвиг тональности (semitones), фейды In/Out и гейн клипа в дБ, нарезка по такту (slice), открытие Edison или Channel Settings.',
    destructive: false,
    schema: obj(
      {
        clip_index: int('0-based индекс клипа в Playlist (из playlist_clips_list).', 0, 100000),
        channel: { type: ['integer', 'string'], description: 'Целевой аудио-канал (имя или 1-based индекс).' },
        source_bpm: num('Исходный темп вокала/лупа BPM (40..300).', 40, 300),
        target_bpm: num('Целевой темп проекта BPM (40..300).', 40, 300),
        semitones: num('Сдвиг высоты тона в полутонах (-24..+24).', -24, 24),
        fade_in_ms: num('Плавный вход Fade In в миллисекундах (>= 0).', 0, 60000),
        fade_out_ms: num('Плавный выход Fade Out в миллисекундах (>= 0).', 0, 60000),
        gain_db: num('Громкость аудиоклипа в дБ (-48..+24).', -48, 24),
        slice_at_bar: num('1-based такт для разрезания клипа на две части.', 1, 500),
        open_edison: bool('Открыть аудиоредактор Edison для этого канала.'),
        open_settings: bool('Открыть окно Channel Settings (для Stretch Pro / Reverse / Normalize).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'project_export_action',
    description:
      'Операции проекта/экспорта и макросы FL: сохранение, консолидация дорожки, экспорт WAV/MP3/MIDI/подорожечных стемов, Stem Extractor, Split by channel, Make unique, перевод клипов в Stretch, Smart Disable и очистка лишних клипов.',
    destructive: false,
    schema: obj(
      {
        action: {
          type: 'string',
          enum: [
            'save_new_version',
            'save',
            'consolidate_track',
            'export_wav',
            'export_mp3',
            'export_midi',
            'export_stems',
            'extract_stems',
            'switch_stretch_mode',
            'switch_stretch_pro',
            'smart_disable',
            'purge_unused_clips',
            'reverse_selected_clips',
            'render_all_tracks',
            'enable_auto_crossfades',
            'auto_to_clip',
            'split_by_channel',
            'make_unique',
          ],
          description: 'Операция проекта/экспорта/макрос.',
        },
        dry_run: DRY,
      },
      ['action'],
    ),
  },
  {
    name: 'sample_load',
    description:
      'Ищет реальный сэмпл (.wav/.mp3/.flac) в твоих драм-китах и штатных паках FL (kick, 808, snare, clap, hat, open_hat, cowbell, riser, impact, crash) и загружает прямо в канал Sampler (с авто-включением Cut Itself для 808/open_hat).',
    destructive: false,
    schema: obj(
      {
        role: {
          type: 'string',
          enum: ['kick', '808', 'bass', 'snare', 'clap', 'hat', 'open_hat', 'perc', 'cowbell', 'riser', 'impact', 'crash', 'fx'],
          description: 'Роль сэмпла.',
        },
        query: str('Уточняющий поиск по имени файла/папки (например "spinz", "memphis cowbell", "vinyl kick").'),
        genre: str('Жанр для подбора сэмпла (phonk, trap, rage, drill, boom_bap, house, techno, lofi).'),
        channel: str('Имя или индекс канала (если не задан — создаст новый канал Sampler с именем роли).'),
        track: int('Insert-дорожка микшера (1…125).', 0, 125),
        cut_itself: bool('Включить Cut Itself (по умолчанию true для 808/bass/open_hat).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'preset_load',
    description:
      'Ищет и загружает готовый .fst пресет в синтезатор/канал (чтобы не играть на Init-звуке: каубелл, суперпила, тёмный пэд, 808, колокольчик и т.д.).',
    destructive: false,
    schema: obj(
      {
        channel: { type: ['integer', 'string'], description: 'Целевой канал (имя или 1-based индекс).' },
        plugin: str('Предпочитаемый плагин пресета (Sytrus, GMS, 3x Osc, Harmless, Harmor, Kepler, FLEX).'),
        query: str('Ключевые слова пресета (например "cowbell", "dark pad", "supersaw", "sub 808").'),
        role: { type: 'string', enum: ['lead', 'pad', 'bass', '808', 'keys', 'pluck'], description: 'Роль инструмента.' },
        genre: str('Жанр (phonk, trap, rage, drill, house, lofi…).'),
        dry_run: DRY,
      },
      ['channel'],
    ),
  },
  {
    name: 'sidechain_setup',
    description:
      'Настраивает настоящий сайдчейн в микшере FL (source → target с silent-посылом 0.0, ставит Fruity Limiter в режиме компрессора на target и настраивает Threshold/Ratio/Release).',
    destructive: false,
    schema: obj(
      {
        source: str('Источник сайдчейна (обычно "Kick" или номер Insert).'),
        target: str('Цель сайдчейна (обычно "808", "Pad" или номер Insert).'),
        depth: num('Глубина сайдчейна 0.1..1.0 (по умолчанию 0.65).', 0.1, 1.0),
        release: num('Скорость отпускания (normalized 0.05..0.8, по умолчанию 0.25).', 0.05, 0.8),
        dry_run: DRY,
      },
      ['source', 'target'],
    ),
  },
  {
    name: 'full_track_build',
    description:
      'Многофазный продюсер-пайплайн для создания большого полноформатного трека (64–96 тактов): [1/5] реальные сэмплы + пресеты + синты, [2/5] раздельные паттерны под каждый слой/секцию + паузы перед дропом, [3/5] полная раскладка аранжировки в Playlist с маркерами и райзерами, [4/5] сайдчейн Кик→808 и автосведение, [5/5] старт воспроизведения в Song mode.',
    destructive: false,
    schema: obj(
      {
        style: str('Жанр/styleId (phonk, trap_dark, rage, drill, boom_bap, house, techno, lofi, detroit, pluggnb).'),
        bpm: num('Темп BPM (60..200).', 60, 200),
        key: str('Тональность (например "Fm", "Am", "C#m").'),
        bars: int('Целевая длина полного трека в тактах (32..96, по умолчанию 64).', 32, 96),
        seed: int('Seed детерминированности.'),
        with_risers: bool('Добавить райзер/импакт на дроп (если есть сэмплы, по умолчанию true).'),
        with_sidechain: bool('Сделать сайдчейн Kick→808 (по умолчанию true).'),
        with_automix: bool('Применить автосведение, моно-низ и мастер-цепь (по умолчанию true).'),
        mode: {
          type: 'string',
          enum: ['auto', 'extend', 'new'],
          description:
            "Режим: 'auto' (сохранить текущие каналы/BPM если проект не пустой), 'extend' (достроить поверх текущего), 'new' (собрать с нуля).",
        },
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'section_add',
    description:
      'Добавляет или вставляет секцию трека (интро, куплет, предроп, дроп/припев, бридж, аутро или продление трека) в Playlist с сохранением существующих клипов и каналов. При вставке интро в начало автоматически сдвигает существующие клипы вправо.',
    destructive: false,
    schema: obj(
      {
        section: {
          type: 'string',
          enum: ['intro', 'verse', 'predrop', 'hook', 'bridge', 'outro', 'extend'],
          description: 'Тип секции: intro, verse, predrop, hook, bridge, outro или extend.',
        },
        bars: int('Длина новой секции в тактах (4..32, кратно 4, по умолчанию 8).', 4, 32),
        position: str(
          "'auto' (интро в начало со сдвигом, остальное в конец трека), 'start' (такт 1 со сдвигом), 'end' (после последнего клипа) или номер такта (например '17').",
        ),
        shift_existing: bool('Сдвинуть существующие клипы вправо при вставке (по умолчанию true для start/intro).'),
        style: str('Стиль трека (если не указан — подбирается автоматически).'),
        key: str('Тональность (по умолчанию "Am" или из текущего контекста).'),
        bpm: num('Темп BPM (если не указан — сохраняется текущий BPM проекта).', 60, 200),
        seed: int('Seed детерминированности.'),
        name: str('Своё название паттерна и маркера (необязательно).'),
        dry_run: DRY,
      },
      ['section'],
    ),
  },
  {
    name: 'auto_mix_critic',
    description:
      'Замкнутый цикл живого сведения: слушает микс через WASAPI Loopback (LUFS, Peak, 6 полос, фаза), сам корректирует громкости, встроенный 3-полосный EQ и ширину/моно-низ, затем перепроверяет звук.',
    destructive: false,
    schema: obj(
      {
        genre: str('Жанр ориентира (phonk, trap, rage, drill, lofi, house…).'),
        target_lufs: num('Целевой LUFS на мастере (например -8.5 для фонка/рейджа, -11 для lo-fi).', -24, -4),
        iterations: int('Количество циклов правки и замера (1..3, по умолчанию 2).', 1, 3),
        duration_ms: int('Длительность каждого прослушивания мс (300..2000, по умолчанию 700).', 300, 2000),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'synth_oneshot',
    description:
      'Встроенный DSP-синтезатор студийных ваншотов и FX (24-bit WAV без внешних библиотек): Spinz 808 и Dist 808 точно в тональность проекта, настоящий Memphis TR-808 Cowbell, пробивной Kick, Snare, Clap, HiHat/OpenHat, синхронный Riser, Sub Drop и Impact — сразу загружает в FL Studio.',
    destructive: false,
    schema: obj(
      {
        kind: {
          type: 'string',
          enum: ['808_spinz', '808_dist', 'cowbell', 'kick', 'snare', 'clap', 'hihat', 'hihat_open', 'riser', 'sub_drop', 'fx_impact'],
          description: 'Тип синтезируемого ваншота или FX.',
        },
        note: str('Нота/тональность (например "C1", "Fm", "F#1", "C5" — особенно важно для 808, sub_drop и cowbell).'),
        bpm: num('Темп BPM (50..220, используется для синхронного riser).', 50, 220),
        bars: int('Длина riser в тактах (1..8, по умолчанию 4).', 1, 8),
        drive: num('Плотность/сатурация 0..1 (по умолчанию 0.45).', 0, 1),
        decay: num('Длительность затухания в секундах (0.04..4.0).', 0.04, 4.0),
        channel: str('Целевой канал в Channel Rack (если не задан — создаст новый канал Sampler).'),
        track: int('Insert-дорожка микшера (0..125).', 0, 125),
        cut_itself: bool('Включить Cut Itself (по умолчанию true для 808/kick/hihat).'),
        seed: int('Seed детерминированности.'),
        dry_run: DRY,
      },
      ['kind'],
    ),
  },
  {
    name: 'vocal_to_chords',
    description:
      'Разбор вокала (Audio-to-MIDI / Call-and-Response): отслеживает высоту тона F0 и паузы в загруженном вокале/акапелле (.wav), автоматически пишет потактовую диатоническую прогрессию аккордов, root-партию 808 и при желании вставляет контр-мелодию строго в паузах между вокальными фразами.',
    destructive: false,
    schema: obj(
      {
        file: str('ID или имя загруженного аудиофайла вокала (если не указан — берётся последний вокал/аудио из чата).'),
        bpm: num('Явный BPM проекта (если уже известен; иначе автоопределит).', 50, 220),
        key: str('Явная тональность (например "Fm", "Am"; иначе автоопределит).'),
        chords_channel: str('Канал для аккордов (по умолчанию "Chords Pad").'),
        bass_channel: str('Канал для 808 баса (по умолчанию "808").'),
        counter_channel: str('Опциональный канал контр-мелодии, которая играет только в паузах голоса (call-and-response).'),
        bars: int('Максимум тактов разбора (4..32).', 4, 32),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'reference_clone',
    description:
      'Деконструктор референс-трека: анализирует прикреплённый референс .wav (BPM, Key, 6-полосный спектр и карту секций Intro/Verse/Pre-Drop/Hook/Bridge/Outro по кривой RMS), строит новый оригинальный 32–96-тактовый трек с такой же структурой и подгоняет EQ под тон референса.',
    destructive: false,
    schema: obj(
      {
        file: str('ID или имя загруженного референс-WAV (если не указан — берётся последний загруженный аудиофайл).'),
        style: str('Стиль аранжировки (phonk, trap_dark, rage, drill, boom_bap, house, techno, lofi…).'),
        bpm: num('Переопределить BPM (иначе берётся BPM референса).', 60, 200),
        key: str('Переопределить тональность (иначе берётся тональность референса).'),
        seed: int('Seed детерминированности.'),
        apply_eq: bool('Подстроить Master EQ под 6-полосный тональный баланс референса (по умолчанию true).'),
        dry_run: DRY,
      },
      [],
    ),
  },
  {
    name: 'chain_preset',
    description:
      'Библиотека «Мои цепочки и звуки»: сохраняет текущую цепочку эффектов и настройки дорожки микшера (например вокальную цепь или фонк-мастер) в локальный JSON или применяет сохранённую цепочку к любому новому проекту/дорожке.',
    destructive: false,
    schema: obj(
      {
        action: {
          type: 'string',
          enum: ['save', 'apply', 'list', 'delete'],
          description: 'save (запомнить цепь дорожки), apply (применить на дорожку), list (список), delete (удалить).',
        },
        name: str('Название цепочки (например "Мой вокал Yeat" или "Фонк Мастер").'),
        target: { type: ['integer', 'string'], description: 'Дорожка микшера или имя канала (Master, Vocal, Lead, 5…).' },
        kind: { type: 'string', enum: ['mixer', 'vocal', 'master', 'channel'], description: 'Тип цепочки при сохранении.' },
        dry_run: DRY,
      },
      ['action'],
    ),
  },
  {
    name: 'undo_last',
    description: 'Откат последней записи журнала (свой откат, не Ctrl+Z).',
    destructive: false,
    schema: obj({ dry_run: DRY }),
  },
  {
    name: 'undo_to',
    description: 'Откат всех записей журнала новее указанной метки времени.',
    destructive: false,
    schema: obj({ ts: str('Метка времени записи журнала (ISO).'), dry_run: DRY }, ['ts']),
  },
];

export function domainDescriptors(): ToolDescriptor[] {
  return DOMAIN_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.schema }));
}
