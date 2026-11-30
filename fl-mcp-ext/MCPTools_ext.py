# FLAI Extended Native MCP Tools for FL Studio 2026 (Python 3.12).
# Delegates all 48 stock tools to MCPTools_orig.pyc and registers 40 additional
# native tools exposing hidden FL Studio Python APIs (presets, multi-pattern,
# Pattern/Song transport, Playlist tracks/markers/clips/fades/slice, 3-band EQ,
# phase, meters, FX slot mix/mute/remove, automation curves, channel pitch/
# swing/quantize/direct load, grid, live WASAPI audio analyzer & Win32 UI hands).
import json
import marshal
import math
import os
import sys
import traceback
from typing import Annotated

import arrangement
import channels
import general
import midi
import mixer
import patterns
import playlist
import plugins
import transport
import ui

if not globals().get('_FLAI_TEST_SKIP_ORIG', False):
    _mcp_dir = os.path.dirname(os.path.abspath(__file__)) if '__file__' in globals() else r'C:\Program Files\Image-Line\FL Studio 2026\System\Tools\MCP'
    _orig_candidates = [
        os.path.join(_mcp_dir, 'MCPTools_orig.pyc'),
        os.path.join(os.environ.get('LOCALAPPDATA', ''), 'flai', 'backups', 'MCPTools.pyc.orig'),
    ]
    _orig_file = next((p for p in _orig_candidates if p and os.path.isfile(p)), None)
    if _orig_file is None:
        raise FileNotFoundError(
            'MCPTools_orig.pyc not found. Restore original MCPTools.pyc or run install-mcp-ext.ps1.'
        )
    with open(_orig_file, 'rb') as _fh:
        _fh.read(16)
        _orig_code = marshal.load(_fh)
    exec(_orig_code, globals())

if 'mcp_tool' not in globals():
    def mcp_tool(func):
        func._is_mcp_tool = True
        return func


def _ext_resolve_plugin(target: str, slot_number: int):
    resolved_index, target_type, api_slot = _resolve_plugin_target(target, slot_number)
    if resolved_index is None:
        return None, None, f"Error: Could not resolve plugin target '{target}' (Slot: {slot_number})."
    return resolved_index, api_slot, None


def _ext_plugin_slot_arg(target_type: str, api_slot: int):
    # plugins.* uses slotIndex=-1 (or omitted) for generators, 0..9 for mixer slots
    return api_slot


@mcp_tool
def plugin_preset_next(
    target: Annotated[str, "Channel (1-based index or name) or Mixer Track (0=Master, 1+=Insert)."],
    slot_number: Annotated[int, "Mixer effect slot 1-10, or -1 for channel generator."] = -1,
    steps: Annotated[int, "Number of presets to advance (1..20, default 1)."] = 1,
) -> str:
    """Switches a generator or effect plugin to the next preset(s) using FL Studio's native preset switcher."""
    try:
        idx, api_slot, err = _ext_resolve_plugin(target, slot_number)
        if err:
            return err
        count = max(1, min(20, int(steps)))
        for _ in range(count):
            try:
                plugins.nextPreset(idx, api_slot)
            except TypeError:
                plugins.nextPreset(idx)
        name = plugins.getPluginName(idx, api_slot)
        return f"Switched '{name}' next preset x{count}."
    except Exception as e:
        return f"Flapi Error: plugin_preset_next failed - {e}"


@mcp_tool
def plugin_preset_prev(
    target: Annotated[str, "Channel (1-based index or name) or Mixer Track (0=Master, 1+=Insert)."],
    slot_number: Annotated[int, "Mixer effect slot 1-10, or -1 for channel generator."] = -1,
    steps: Annotated[int, "Number of presets to step backward (1..20, default 1)."] = 1,
) -> str:
    """Switches a generator or effect plugin to the previous preset(s) using FL Studio's native preset switcher."""
    try:
        idx, api_slot, err = _ext_resolve_plugin(target, slot_number)
        if err:
            return err
        count = max(1, min(20, int(steps)))
        for _ in range(count):
            try:
                plugins.prevPreset(idx, api_slot)
            except TypeError:
                plugins.prevPreset(idx)
        name = plugins.getPluginName(idx, api_slot)
        return f"Switched '{name}' previous preset x{count}."
    except Exception as e:
        return f"Flapi Error: plugin_preset_prev failed - {e}"


@mcp_tool
def plugin_preset_info(
    target: Annotated[str, "Channel (1-based index or name) or Mixer Track (0=Master, 1+=Insert)."],
    slot_number: Annotated[int, "Mixer effect slot 1-10, or -1 for channel generator."] = -1,
) -> str:
    """Returns plugin name and total preset count available via FL Studio's preset switcher."""
    try:
        idx, api_slot, err = _ext_resolve_plugin(target, slot_number)
        if err:
            return err
        name = plugins.getPluginName(idx, api_slot)
        try:
            preset_count = plugins.getPresetCount(idx, api_slot)
        except Exception:
            preset_count = -1
        return f"Plugin '{name}': preset_count={preset_count}."
    except Exception as e:
        return f"Flapi Error: plugin_preset_info failed - {e}"


@mcp_tool
def pattern_list() -> str:
    """Lists current active pattern and existing non-empty/named patterns in FL Studio."""
    try:
        current = patterns.patternNumber()
        total = patterns.patternCount()
        lines = [f"Current pattern: #{current} ('{patterns.getPatternName(current)}'), total active: {total}."]
        limit = min(max(int(total) + 10, 32), 200)
        for pat in range(1, limit + 1):
            try:
                is_def = patterns.isPatternDefault(pat)
            except Exception:
                is_def = False
            if not is_def or pat == current:
                try:
                    pname = patterns.getPatternName(pat)
                    plen = patterns.getPatternLength(pat)
                except Exception:
                    pname, plen = f"Pattern {pat}", 0
                lines.append(f"  {pat}: {pname} (length={plen} beats/steps)")
        return "\n".join(lines)
    except Exception as e:
        return f"Flapi Error: pattern_list failed - {e}"


@mcp_tool
def pattern_select(
    pattern_number: Annotated[int, "1-based pattern number to activate (e.g. 1, 2, 3)."],
) -> str:
    """Selects and jumps to a specific pattern number in FL Studio."""
    try:
        num = max(1, int(pattern_number))
        patterns.jumpToPattern(num)
        return f"Selected pattern #{num} ('{patterns.getPatternName(num)}')."
    except Exception as e:
        return f"Flapi Error: pattern_select failed - {e}"


@mcp_tool
def pattern_create(
    name: Annotated[str, "Optional pattern name (e.g. 'Verse', 'Hook', 'Drums')."] = "",
    colour: Annotated[str, "Optional hex/named colour (e.g. '#ff8c38' or 'blue')."] = "",
    length_steps: Annotated[int, "Optional pattern length in steps/beats (0 = leave default)."] = 0,
) -> str:
    """Finds the next empty pattern, switches to it, and optionally renames, colors and resizes it."""
    try:
        try:
            pat = patterns.findFirstNextEmptyPat(0)
        except TypeError:
            pat = patterns.findFirstNextEmptyPat()
        if not pat or pat <= 0:
            pat = int(patterns.patternCount()) + 1
        patterns.jumpToPattern(pat)
        if name and name.strip():
            patterns.setPatternName(pat, name.strip())
        if colour and colour.strip() and '_parse_colour' in globals():
            col_int = _parse_colour(colour.strip())
            if col_int is not None:
                patterns.setPatternColor(pat, col_int)
        if int(length_steps) > 0:
            try:
                patterns.setPatternLength(pat, int(length_steps))
            except Exception:
                pass
        return f"Created & selected pattern #{pat} ('{patterns.getPatternName(pat)}')."
    except Exception as e:
        return f"Flapi Error: pattern_create failed - {e}"


@mcp_tool
def pattern_clone(
    name: Annotated[str, "Optional name for the cloned pattern."] = "",
) -> str:
    """Clones the currently active pattern into a new pattern and optionally renames it."""
    try:
        src = patterns.patternNumber()
        patterns.clonePattern()
        dst = patterns.patternNumber()
        if name and name.strip():
            patterns.setPatternName(dst, name.strip())
        return f"Cloned pattern #{src} -> #{dst} ('{patterns.getPatternName(dst)}')."
    except Exception as e:
        return f"Flapi Error: pattern_clone failed - {e}"


@mcp_tool
def transport_mode(
    mode: Annotated[str, "Playback loop mode: 'pattern' or 'song' (or 'toggle')."] = "song",
    song_pos_bars: Annotated[int, "Optional 1-based bar position to seek in Song mode (-1 = keep)."] = -1,
) -> str:
    """Switches FL Studio playback between Pattern mode and Song (Playlist) mode and optionally seeks."""
    try:
        m = mode.strip().lower()
        cur = int(transport.getLoopMode())
        if m == 'toggle':
            transport.setLoopMode()
        elif m == 'song' and cur != 1:
            transport.setLoopMode()
        elif m == 'pattern' and cur != 0:
            transport.setLoopMode()
        new_mode = 'song' if int(transport.getLoopMode()) == 1 else 'pattern'
        if int(song_pos_bars) >= 1:
            bar0 = float(int(song_pos_bars) - 1)
            try:
                transport.setSongPos(bar0 / 100.0 if bar0 < 1 else bar0, 0)
            except TypeError:
                transport.setSongPos(bar0)
        return f"Transport mode is now '{new_mode}'."
    except Exception as e:
        return f"Flapi Error: transport_mode failed - {e}"


@mcp_tool
def transport_record(
    state: Annotated[str, "'toggle', 'on', or 'off'."] = "toggle",
) -> str:
    """Arms or toggles recording in FL Studio."""
    try:
        s = state.strip().lower()
        cur = bool(transport.isRecording())
        if s == 'toggle' or (s == 'on' and not cur) or (s == 'off' and cur):
            transport.record()
        now = bool(transport.isRecording())
        return f"Recording is {'ON' if now else 'OFF'}."
    except Exception as e:
        return f"Flapi Error: transport_record failed - {e}"


@mcp_tool
def playlist_track_control(
    track_number: Annotated[int, "1-based Playlist track index (DO NOT subtract 1)."],
    mute: Annotated[int, "1 to mute, 0 to unmute, -1 to leave unchanged."] = -1,
    solo: Annotated[int, "1 to solo, 0 to unsolo, -1 to leave unchanged."] = -1,
    select: Annotated[int, "1 to select track, 0 to deselect, -1 to leave unchanged."] = -1,
) -> str:
    """Controls mute, solo, and selection state on a Playlist track."""
    try:
        tr = max(1, int(track_number))
        actions = []
        if int(mute) in (0, 1):
            cur = bool(playlist.isTrackMuted(tr))
            if (int(mute) == 1 and not cur) or (int(mute) == 0 and cur):
                try:
                    playlist.muteTrack(tr, int(mute))
                except TypeError:
                    playlist.muteTrack(tr)
            actions.append(f"mute={playlist.isTrackMuted(tr)}")
        if int(solo) in (0, 1):
            cur = bool(playlist.isTrackSolo(tr))
            if (int(solo) == 1 and not cur) or (int(solo) == 0 and cur):
                try:
                    playlist.soloTrack(tr, int(solo))
                except TypeError:
                    playlist.soloTrack(tr)
            actions.append(f"solo={playlist.isTrackSolo(tr)}")
        if int(select) in (0, 1):
            cur = bool(playlist.isTrackSelected(tr))
            if (int(select) == 1 and not cur) or (int(select) == 0 and cur):
                playlist.selectTrack(tr)
            actions.append(f"selected={playlist.isTrackSelected(tr)}")
        name = playlist.getTrackName(tr)
        return f"Playlist Track {tr} ('{name}'): {', '.join(actions) or 'no changes'}."
    except Exception as e:
        return f"Flapi Error: playlist_track_control failed - {e}"


@mcp_tool
def arrangement_marker_add(
    name: Annotated[str, "Marker label (e.g. 'Intro', 'Verse 1', 'Hook')."],
    bar: Annotated[int, "1-based bar position for the marker."] = 1,
) -> str:
    """Adds a named section marker at the given bar in the current FL Studio Playlist arrangement."""
    try:
        b = max(1, int(bar))
        ppq = 96
        try:
            ppq = max(1, int(general.getRecPPQ()))
        except Exception:
            pass
        tick_pos = (b - 1) * 4 * ppq
        try:
            arrangement.addAutoTimeMarker(tick_pos, name.strip() or f"Bar {b}")
        except TypeError:
            arrangement.addAutoTimeMarker(tick_pos)
        return f"Added arrangement marker '{name}' at bar {b}."
    except Exception as e:
        return f"Flapi Error: arrangement_marker_add failed - {e}"


@mcp_tool
def arrangement_marker_jump(
    delta: Annotated[int, "+1 for next marker, -1 for previous marker."] = 1,
) -> str:
    """Jumps playback/selection cursor to the next or previous Playlist arrangement marker."""
    try:
        d = 1 if int(delta) >= 0 else -1
        try:
            arrangement.jumpToMarker(d, False)
        except TypeError:
            arrangement.jumpToMarker(d)
        try:
            cur_name = arrangement.getMarkerName(0)
        except Exception:
            cur_name = ""
        return f"Jumped marker delta={d}{f' ({cur_name})' if cur_name else ''}."
    except Exception as e:
        return f"Flapi Error: arrangement_marker_jump failed - {e}"


@mcp_tool
def arrangement_selection(
    start_bar: Annotated[int, "1-based start bar of Playlist loop selection."] = 1,
    end_bar: Annotated[int, "1-based exclusive end bar (0 to clear selection)."] = 0,
) -> str:
    """Sets or clears the Playlist time selection / loop region."""
    try:
        if int(end_bar) <= 0:
            arrangement.selectionClear()
            return "Cleared Playlist selection."
        s = max(1, int(start_bar))
        e = max(s + 1, int(end_bar))
        ppq = 96
        try:
            ppq = max(1, int(general.getRecPPQ()))
        except Exception:
            pass
        arrangement.selectionSet((s - 1) * 4 * ppq, (e - 1) * 4 * ppq)
        return f"Set Playlist selection bars {s}..{e}."
    except Exception as e:
        return f"Flapi Error: arrangement_selection failed - {e}"


@mcp_tool
def mixer_track_advanced(
    target_track: Annotated[str, "Mixer track name or 0-based visual index ('0'=Master, '1'=Insert 1, 'Lead')."],
    stereo_separation: Annotated[float, "Stereo separation -1.0 (100% merged/mono) to +1.0 (100% separated). Pass -999 to keep."] = -999.0,
    arm: Annotated[int, "1 to arm track for recording, 0 to disarm, -1 to leave unchanged."] = -1,
    fx_enabled: Annotated[int, "1 to enable FX slots, 0 to bypass all FX slots, -1 to leave unchanged."] = -1,
) -> str:
    """Controls mixer stereo separation (-1..+1), recording arm, FX slot bypass, and reads live peaks."""
    try:
        indices = _get_target_track_indices(target_track)
        if not indices:
            return f"Error: Mixer track '{target_track}' not found."
        results = []
        for idx in indices:
            parts = []
            if -1.0 <= float(stereo_separation) <= 1.0:
                val = max(-1.0, min(1.0, float(stereo_separation)))
                mixer.setTrackStereoSep(idx, val)
                parts.append(f"stereo_sep={round(float(mixer.getTrackStereoSep(idx)), 2)}")
            if int(arm) in (0, 1):
                cur = bool(mixer.isTrackArmed(idx))
                if (int(arm) == 1 and not cur) or (int(arm) == 0 and cur):
                    mixer.armTrack(idx)
                parts.append(f"armed={mixer.isTrackArmed(idx)}")
            if int(fx_enabled) in (0, 1):
                cur = bool(mixer.isTrackSlotsEnabled(idx))
                if (int(fx_enabled) == 1 and not cur) or (int(fx_enabled) == 0 and cur):
                    try:
                        mixer.enableTrackSlots(idx, int(fx_enabled))
                    except TypeError:
                        mixer.enableTrackSlots(idx)
                parts.append(f"fx_enabled={mixer.isTrackSlotsEnabled(idx)}")
            try:
                peak = round(float(mixer.getTrackPeaks(idx, 2)), 3)
                parts.append(f"peak={peak}")
            except Exception:
                pass
            results.append(f"Track {idx} ('{mixer.getTrackName(idx)}'): {', '.join(parts)}")
        return "\n".join(results)
    except Exception as e:
        return f"Flapi Error: mixer_track_advanced failed - {e}"


@mcp_tool
def ui_action(
    action: Annotated[str, "Action: 'copy', 'paste', 'cut', 'delete', 'undo', 'redo', 'focus_playlist', 'focus_mixer', 'focus_channel_rack', 'focus_piano_roll', 'focus_browser', 'enter', 'escape'."],
) -> str:
    """Executes an FL Studio UI, clipboard, focus or undo/redo action."""
    try:
        act = action.strip().lower()
        focus_map = {
            'focus_mixer': ('mixer', 'widMixer'),
            'focus_channel_rack': ('channel rack', 'widChannelRack'),
            'focus_playlist': ('playlist', 'widPlaylist'),
            'focus_piano_roll': ('piano roll', 'widPianoRoll'),
            'focus_browser': ('browser', 'widBrowser'),
        }
        if act in focus_map:
            win_key, midi_attr = focus_map[act]
            wid = WINDOW_NAME_TO_INDEX.get(win_key) if 'WINDOW_NAME_TO_INDEX' in globals() else getattr(midi, midi_attr, None)
            if wid is not None:
                ui.showWindow(wid)
                ui.setFocused(wid)
                return f"Focused FL window '{win_key}'."
            return f"Error: window id for '{act}' unavailable."
        if act == 'copy':
            ui.copy()
        elif act == 'paste':
            ui.paste()
        elif act == 'cut':
            ui.cut()
        elif act == 'delete':
            ui.delete()
        elif act == 'enter':
            ui.enter()
        elif act == 'escape':
            ui.escape()
        elif act == 'undo':
            general.undoUp()
        elif act == 'redo':
            general.undoDown()
        else:
            return f"Error: Unknown ui_action '{action}'."
        return f"Executed ui_action '{act}'."
    except Exception as e:
        return f"Flapi Error: ui_action failed - {e}"


@mcp_tool
def mixer_eq_set(
    target_track: Annotated[str, "Mixer track name or 0-based visual index ('0'=Master, '1'=Insert 1, 'Lead')."],
    band: Annotated[int, "Built-in Mixer 3-band EQ index: 0=Low, 1=Mid, 2=High."] = 0,
    gain: Annotated[float, "Band gain (-1.0..+1.0, or normalized 0..1 depending on FL stub; -999 to keep)."] = -999.0,
    freq: Annotated[float, "Band frequency (0.0..1.0; -999 to keep)."] = -999.0,
    bandwidth: Annotated[float, "Band Q/bandwidth (0.0..1.0; -999 to keep)."] = -999.0,
) -> str:
    """Controls FL Studio's built-in 3-band Mixer EQ on any track (gain, frequency, bandwidth)."""
    try:
        indices = _get_target_track_indices(target_track)
        if not indices:
            return f"Error: Mixer track '{target_track}' not found."
        b = max(0, min(2, int(band)))
        results = []
        for idx in indices:
            if float(gain) > -500.0:
                mixer.setEqGain(idx, b, max(-1.0, min(1.0, float(gain))))
            if float(freq) > -500.0:
                mixer.setEqFrequency(idx, b, max(0.0, min(1.0, float(freq))))
            if float(bandwidth) > -500.0:
                mixer.setEqBandwidth(idx, b, max(0.0, min(1.0, float(bandwidth))))
            g = round(float(mixer.getEqGain(idx, b)), 3)
            f = round(float(mixer.getEqFrequency(idx, b)), 3)
            bw = round(float(mixer.getEqBandwidth(idx, b)), 3)
            results.append(f"Track {idx} ('{mixer.getTrackName(idx)}') EQ band {b}: gain={g}, freq={f}, bw={bw}")
        return "\n".join(results)
    except Exception as e:
        return f"Flapi Error: mixer_eq_set failed - {e}"


@mcp_tool
def mixer_phase_stereo(
    target_track: Annotated[str, "Mixer track name or 0-based visual index ('0'=Master, '1'=Insert 1, '808')."],
    reverse_polarity: Annotated[int, "1 to invert phase, 0 for normal, -1 to leave unchanged."] = -1,
    swap_channels: Annotated[int, "1 to swap L/R channels, 0 for normal, -1 to leave unchanged."] = -1,
) -> str:
    """Controls mixer track polarity (phase invert) and L/R stereo channel swap."""
    try:
        indices = _get_target_track_indices(target_track)
        if not indices:
            return f"Error: Mixer track '{target_track}' not found."
        results = []
        for idx in indices:
            if int(reverse_polarity) in (0, 1):
                cur = bool(mixer.isTrackRevPolarity(idx))
                if (int(reverse_polarity) == 1 and not cur) or (int(reverse_polarity) == 0 and cur):
                    try:
                        mixer.revTrackPolarity(idx, int(reverse_polarity))
                    except TypeError:
                        mixer.revTrackPolarity(idx)
            if int(swap_channels) in (0, 1):
                cur = bool(mixer.isTrackSwapChannels(idx))
                if (int(swap_channels) == 1 and not cur) or (int(swap_channels) == 0 and cur):
                    try:
                        mixer.swapTrackChannels(idx, int(swap_channels))
                    except TypeError:
                        mixer.swapTrackChannels(idx)
            results.append(
                f"Track {idx} ('{mixer.getTrackName(idx)}'): rev_polarity={bool(mixer.isTrackRevPolarity(idx))}, swap_lr={bool(mixer.isTrackSwapChannels(idx))}"
            )
        return "\n".join(results)
    except Exception as e:
        return f"Flapi Error: mixer_phase_stereo failed - {e}"


@mcp_tool
def mix_meters(
    max_tracks: Annotated[int, "Maximum number of mixer tracks to inspect (default 24)."] = 24,
) -> str:
    """Reads live peak levels (Master + named/active Insert tracks) to spot clipping or quiet channels."""
    try:
        limit = max(1, min(int(mixer.trackCount()), int(max_tracks)))
        lines = []
        clips = []
        for idx in range(limit):
            name = mixer.getTrackName(idx)
            try:
                peak = round(float(mixer.getTrackPeaks(idx, 2)), 3)
            except Exception:
                peak = 0.0
            if idx == 0 or peak > 0.001 or (name and not name.startswith('Insert ')):
                flag = " [CLIP!]" if peak >= 0.98 else ""
                if peak >= 0.98:
                    clips.append(f"{idx}:{name or 'Master'}")
                lines.append(f"  {idx}: {name or f'Insert {idx}'} peak={peak}{flag}")
        header = f"Live Mix Meters (scanned {limit}):"
        if clips:
            header += f" CLIPPING on {', '.join(clips)}!"
        return "\n".join([header] + (lines if lines else ["  No active signals detected."]))
    except Exception as e:
        return f"Flapi Error: mix_meters failed - {e}"


@mcp_tool
def channel_advanced(
    target_channel: Annotated[str, "Channel 1-based index or name."],
    pitch: Annotated[float, "Channel pitch offset (-1.0..+1.0, -999 to keep)."] = -999.0,
    open_editor: Annotated[int, "1 to open/focus generator plugin window, 0 to close, -1 to skip."] = -1,
    open_settings: Annotated[int, "1 to open Channel Settings window, 0 to close, -1 to skip."] = -1,
    preview_note: Annotated[int, "MIDI note 0..127 to audition on channel (-1 to skip, e.g. 60=C5)."] = -1,
    velocity: Annotated[int, "Audition note velocity 1..127 (default 100)."] = 100,
) -> str:
    """Sets channel pitch, opens/focuses generator plugin GUI or Channel Settings, and triggers preview notes."""
    try:
        indices = _get_target_channel_indices(target_channel)
        if not indices:
            return f"Error: Channel '{target_channel}' not found."
        idx = indices[0]
        parts = []
        if -1.0 <= float(pitch) <= 1.0:
            p = max(-1.0, min(1.0, float(pitch)))
            channels.setChannelPitch(idx, p)
            parts.append(f"pitch={round(float(channels.getChannelPitch(idx)), 3)}")
        if int(open_editor) in (0, 1):
            channels.showEditor(idx, int(open_editor))
            if int(open_editor) == 1:
                try:
                    channels.focusEditor(idx)
                except Exception:
                    pass
            parts.append(f"editor={'open' if int(open_editor) == 1 else 'closed'}")
        if int(open_settings) in (0, 1):
            channels.showCSForm(idx, int(open_settings))
            parts.append(f"settings={'open' if int(open_settings) == 1 else 'closed'}")
        if 0 <= int(preview_note) <= 127:
            vel = max(1, min(127, int(velocity)))
            channels.midiNoteOn(idx, int(preview_note), vel)
            parts.append(f"preview_note={int(preview_note)} vel={vel}")
        return f"Channel {idx + 1} ('{channels.getChannelName(idx)}'): {', '.join(parts) or 'no changes'}."
    except Exception as e:
        return f"Flapi Error: channel_advanced failed - {e}"


@mcp_tool
def project_grid_transport(
    snap_mode: Annotated[int, "Snap grid mode index (-999 to keep)."] = -999,
    hor_zoom: Annotated[int, "Horizontal zoom delta (-10..+10, 0 to skip)."] = 0,
    ver_zoom: Annotated[int, "Vertical zoom delta (-10..+10, 0 to skip)."] = 0,
    numerator: Annotated[int, "Time signature numerator (e.g. 3 or 4, 0 to skip)."] = 0,
    denominator: Annotated[int, "Time signature denominator (e.g. 4 or 8, 0 to skip)."] = 0,
    metronome: Annotated[int, "1 to toggle metronome via globalTransport, -1 to skip."] = -1,
) -> str:
    """Adjusts FL Studio snap grid, zoom, time signature (numerator/denominator), and metronome."""
    try:
        parts = []
        if int(snap_mode) > -500:
            ui.setSnapMode(int(snap_mode))
            parts.append(f"snap={int(snap_mode)}")
        if int(hor_zoom) != 0:
            ui.horZoom(int(hor_zoom))
            parts.append(f"hor_zoom={int(hor_zoom)}")
        if int(ver_zoom) != 0:
            ui.verZoom(int(ver_zoom))
            parts.append(f"ver_zoom={int(ver_zoom)}")
        if int(numerator) > 0:
            general.setNumerator(int(numerator))
            parts.append(f"num={int(numerator)}")
        if int(denominator) > 0:
            general.setDenominator(int(denominator))
            parts.append(f"den={int(denominator)}")
        if int(metronome) in (0, 1):
            cmd = getattr(midi, 'FPT_Metronome', 110)
            transport.globalTransport(cmd, 1)
            parts.append("metronome=toggled")
        return f"Project grid/transport: {', '.join(parts) or 'no changes'}."
    except Exception as e:
        return f"Flapi Error: project_grid_transport failed - {e}"


# ─── Native Playlist Clip Engine (IDA-verified RVAs for FLEngine_x64.dll) ────

_RVA_GET_ACTIVE_ARR = 0xEE7AD0
_RVA_COMPACT_DELETED = 0xEE5620
_RVA_CHANNELS_LIST_PTR = 0x11E3FC0
_RVA_LOCK_OBJ = 0x11E3DB0
_RVA_FL_LOCK = 0x232E0
_RVA_FL_UNLOCK = 0x23980
_RVA_PLAYLIST_FORM_PTR = 0x11E5370
_RVA_REFRESH_PLAYLIST = 0xA51230

_SIG_GET_ACTIVE_ARR = bytes.fromhex("488b05a980680048630d82092f00488b")
_SIG_COMPACT_DELETED = bytes.fromhex("55415641555756534883ec68488bec48")


def _pl_track_to_internal(track_1based: int) -> int:
    t = int(track_1based)
    if t < 1 or t > 500:
        raise ValueError(f"Playlist track must be 1..500, got {t}")
    return 500 - t


def _pl_internal_to_track(internal_id: int) -> int:
    return 500 - int(internal_id)


def _pl_encode_pattern_id(pattern_1based: int) -> int:
    p = int(pattern_1based)
    if p < 1 or p > 999:
        raise ValueError(f"Pattern index must be 1..999, got {p}")
    return ((20480 + p) & 0xFFFF) << 16


def _pl_encode_channel_id(channel_internal_id: int) -> int:
    cid = int(channel_internal_id)
    if cid < 0 or cid >= 20480:
        raise ValueError(f"Invalid channel internal id {cid}")
    return (cid & 0xFFFF) << 16


def _pl_decode_clip_id(item_id_packed: int):
    val = int(item_id_packed) & 0xFFFFFFFF
    if val == 0xFFFFFFFF:
        return ("deleted", 0)
    hi = (val >> 16) & 0xFFFF
    if hi >= 20480:
        return ("pattern", hi - 20480)
    return ("channel", hi)


def _pl_ppq() -> int:
    try:
        return max(24, int(general.getRecPPQ()))
    except Exception:
        return 96


def _pl_bars_to_ticks(bars_1based: float) -> int:
    ppq = _pl_ppq()
    return max(0, int(round((float(bars_1based) - 1.0) * 4.0 * ppq)))


def _pl_length_bars_to_ticks(length_bars: float) -> int:
    ppq = _pl_ppq()
    return max(1, int(round(float(length_bars) * 4.0 * ppq)))


def _get_native():
    if '__file__' in globals():
        local_dir = os.path.dirname(os.path.abspath(__file__))
        if local_dir and os.path.isfile(os.path.join(local_dir, '_flai_native.pyd')):
            if sys.path[:1] != [local_dir]:
                if local_dir in sys.path:
                    sys.path.remove(local_dir)
                sys.path.insert(0, local_dir)
    try:
        import _flai_native
        return _flai_native, None
    except ImportError:
        for d in (
            r'C:\Program Files\Image-Line\FL Studio 2026\System\Tools\MCP',
            r'C:\Program Files\Image-Line\FL Studio 2026\Shared\Python',
        ):
            if d and d not in sys.path and os.path.isdir(d):
                sys.path.insert(0, d)
        try:
            import _flai_native
            return _flai_native, None
        except Exception as e:
            return None, f"_flai_native.pyd not loaded: {e}"
    except Exception as e:
        return None, f"_flai_native.pyd error: {e}"


@mcp_tool
def playlist_clips_list(
    track: Annotated[int, "1-based Playlist track to filter (0 = all tracks)."] = 0,
) -> str:
    """Lists native Playlist clips (pattern, audio, automation) with bar positions, lengths, and tracks."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err, "clips": []}, ensure_ascii=False)
        data = json.loads(native.playlist_clips_list(int(track)))
        if not data.get("ok"):
            return json.dumps(data, ensure_ascii=False)
        ppq = _pl_ppq()
        clips = []
        for c in data.get("clips", []):
            pos_t = int(c.get("position_ticks", 0))
            len_t = int(c.get("length_ticks", 0))
            kind = c.get("kind")
            pat_num = c.get("pattern")
            ch_idx = c.get("channel")
            name = ""
            if kind == "pattern" and pat_num is not None:
                try:
                    name = str(patterns.getPatternName(int(pat_num)))
                except Exception:
                    name = f"Pattern {pat_num}"
            elif kind == "channel":
                if ch_idx is not None:
                    try:
                        name = str(channels.getChannelName(int(ch_idx)))
                    except Exception:
                        name = f"Channel {int(ch_idx) + 1}"
                else:
                    name = f"ChannelID#{c.get('channel_internal_id')}"
            clip_entry = {
                "index": c.get("index"),
                "track": c.get("track"),
                "position_ticks": pos_t,
                "position_bars": round(pos_t / (4.0 * ppq) + 1.0, 4),
                "length_ticks": len_t,
                "length_bars": round(len_t / (4.0 * ppq), 4),
                "kind": kind,
                "pattern": pat_num,
                "channel": ch_idx,
                "name": name,
            }
            if kind == "channel":
                clip_entry["fade_in_ms"] = c.get("fade_in_ms", 0.0)
                clip_entry["fade_out_ms"] = c.get("fade_out_ms", 0.0)
                clip_entry["gain"] = c.get("gain", 1.0)
            clips.append(clip_entry)
        return json.dumps({"ok": True, "ppq": ppq, "count": len(clips), "clips": clips}, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clips_list failed: {e}", "clips": []}, ensure_ascii=False)


@mcp_tool
def playlist_clip_add(
    track: Annotated[int, "1-based Playlist track index (1..500)."],
    position_bars: Annotated[float, "1-based start bar (1.0 = start of song)."] = 1.0,
    length_bars: Annotated[float, "Length in bars (<= 0 uses pattern length or 4 bars for channels)."] = 0.0,
    pattern: Annotated[int, "1-based pattern index to place as Pattern clip (0 if placing a channel)."] = 0,
    channel: Annotated[int, "0-based Channel Rack index to place Audio/Automation clip (-1 if placing pattern)."] = -1,
    position_ticks: Annotated[int, "Optional exact start position in ticks (>= 0 overrides position_bars)."] = -1,
    length_ticks: Annotated[int, "Optional exact length in ticks (> 0 overrides length_bars)."] = -1,
) -> str:
    """Places a native Pattern, Audio, or Automation clip directly onto a FL Studio Playlist track."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        _pl_track_to_internal(int(track))
        pat = int(pattern)
        ch = int(channel)
        if pat <= 0 and ch < 0:
            return json.dumps({"ok": False, "error": "Specify either pattern (>=1) or channel (>=0)."}, ensure_ascii=False)
        ppq = _pl_ppq()
        pos_t = int(position_ticks) if int(position_ticks) >= 0 else _pl_bars_to_ticks(position_bars)
        if int(length_ticks) > 0:
            len_t = int(length_ticks)
        elif float(length_bars) > 0:
            len_t = _pl_length_bars_to_ticks(length_bars)
        elif pat >= 1:
            try:
                steps = max(4, int(patterns.getPatternLength(pat)))
            except Exception:
                steps = 16
            len_t = max(1, int(round(steps * (ppq / 4.0))))
        else:
            len_t = _pl_length_bars_to_ticks(4.0)

        data = json.loads(native.playlist_clip_add(int(track), pos_t, len_t, pat, ch))
        if not data.get("ok"):
            return json.dumps(data, ensure_ascii=False)
        data["pattern"] = pat if pat >= 1 else None
        data["channel"] = ch if ch >= 0 else None
        data["position_bars"] = round(pos_t / (4.0 * ppq) + 1.0, 4)
        data["length_bars"] = round(len_t / (4.0 * ppq), 4)
        return json.dumps(data, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clip_add failed: {e}"}, ensure_ascii=False)


@mcp_tool
def playlist_clip_move(
    clip_index: Annotated[int, "0-based clip index from playlist_clips_list."],
    new_track: Annotated[int, "New 1-based Playlist track (0 = keep current track)."] = 0,
    new_position_bars: Annotated[float, "New 1-based start bar (< 0 = keep current position)."] = -1.0,
    new_length_bars: Annotated[float, "New length in bars (<= 0 = keep current length)."] = 0.0,
) -> str:
    """Moves or resizes an existing native Playlist clip by clip_index."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        ppq = _pl_ppq()
        pos_t = _pl_bars_to_ticks(new_position_bars) if float(new_position_bars) >= 0.0 else -1
        len_t = _pl_length_bars_to_ticks(new_length_bars) if float(new_length_bars) > 0.0 else 0
        data = json.loads(native.playlist_clip_move(int(clip_index), int(new_track), pos_t, len_t))
        if not data.get("ok"):
            return json.dumps(data, ensure_ascii=False)
        final_pos = int(data.get("position_ticks", 0))
        final_len = int(data.get("length_ticks", 0))
        data["position_bars"] = round(final_pos / (4.0 * ppq) + 1.0, 4)
        data["length_bars"] = round(final_len / (4.0 * ppq), 4)
        return json.dumps(data, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clip_move failed: {e}"}, ensure_ascii=False)


@mcp_tool
def playlist_clip_delete(
    clip_index: Annotated[int, "0-based clip index to delete (-1 to delete all clips on track)."] = -1,
    track: Annotated[int, "1-based Playlist track to clear when clip_index < 0."] = 0,
) -> str:
    """Deletes a native Playlist clip by index, or all clips on the given Playlist track."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.playlist_clip_delete(int(clip_index), int(track)))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clip_delete failed: {e}"}, ensure_ascii=False)


@mcp_tool
def mixer_fx_control(
    track: Annotated[int, "Mixer track index (0=Master, 1+=Insert)."],
    slot: Annotated[int, "Effect slot 1..10 (1-based)."],
    action: Annotated[str, "Action: 'info', 'set_mix', 'set_mute', or 'remove'."] = "info",
    mix_level: Annotated[float, "Wet/dry mix level 0.0..1.0 for action='set_mix'."] = -1.0,
    muted: Annotated[int, "1 to mute/bypass FX slot, 0 to unmute/enable for action='set_mute'."] = -1,
) -> str:
    """Inspects or controls a mixer FX slot: dry/wet mix level, slot mute/bypass, or slot removal."""
    try:
        tr = int(track)
        sl = int(slot)
        if sl < 1 or sl > 10:
            return f"Error: slot must be 1..10, got {sl}."
        slot_0 = sl - 1
        act = action.strip().lower()
        if act == "remove":
            import ilmcp
            ilmcp.addEffect("", tr, slot_0)
            return f"Removed FX slot {sl} on mixer track {tr}."
        if act == "set_mix":
            lvl = max(0.0, min(1.0, float(mix_level if float(mix_level) >= 0.0 else 1.0)))
            mixer.setPluginMixLevel(tr, slot_0, lvl)
            cur = round(float(mixer.getPluginMixLevel(tr, slot_0)), 3)
            return f"Mixer {tr} slot {sl}: mix_level={cur}."
        if act == "set_mute":
            if int(muted) not in (0, 1):
                cur_m = bool(mixer.getPluginMuteState(tr, slot_0))
                target_m = 0 if cur_m else 1
            else:
                target_m = int(muted)
            mixer.setPluginMuteState(tr, slot_0, bool(target_m))
            cur = bool(mixer.getPluginMuteState(tr, slot_0))
            return f"Mixer {tr} slot {sl}: muted={cur}."
        cur_lvl = round(float(mixer.getPluginMixLevel(tr, slot_0)), 3)
        cur_mute = bool(mixer.getPluginMuteState(tr, slot_0))
        return f"Mixer {tr} slot {sl}: mix_level={cur_lvl}, muted={cur_mute}."
    except Exception as e:
        return f"Flapi Error: mixer_fx_control failed - {e}"


@mcp_tool
def channel_groove_quantize(
    action: Annotated[str, "Action: 'get_swing', 'set_swing', 'quick_quantize', 'clear_pattern', 'duplicate_pattern_data', 'dump_score_log', 'launch_audio_editor', 'show_picker', 'show_notification'."],
    channel: Annotated[int, "0-based Channel Rack index (-1 for selectedChannel)."] = -1,
    pattern: Annotated[int, "1-based pattern index (-1 for current patternNumber)."] = -1,
    value: Annotated[float, "Numeric value (e.g. swing 0.0..1.0 or score log seconds)."] = 0.0,
    message: Annotated[str, "Text payload for show_notification or optional secondary pattern."] = "",
) -> str:
    """Controls FL Studio groove swing, quick quantize, pattern data clear/duplicate, score log dump, Edison, picker, and notifications."""
    try:
        act = action.strip().lower()
        ch_idx = int(channel) if int(channel) >= 0 else int(channels.selectedChannel())
        pat_idx = int(pattern) if int(pattern) >= 1 else int(patterns.patternNumber())
        if act == "get_swing":
            return f"Swing: {round(float(channels.getSwing()), 4)}."
        if act == "set_swing":
            sv = max(0.0, min(1.0, float(value)))
            channels.setSwing(sv)
            return f"Set swing={round(float(channels.getSwing()), 4)}."
        if act == "quick_quantize":
            try:
                channels.quickQuantize(ch_idx, 1)
            except TypeError:
                channels.quickQuantize(ch_idx)
            return f"Quick-quantized channel {ch_idx}."
        if act == "clear_pattern":
            patterns.clearPattern(pat_idx)
            return f"Cleared pattern #{pat_idx}."
        if act == "duplicate_pattern_data":
            try:
                dst = int(message) if message.strip().isdigit() else int(patterns.findFirstNextEmptyPat(0))
                patterns.duplicatePatternData(pat_idx, dst)
                return f"Duplicated pattern data #{pat_idx} -> #{dst}."
            except TypeError:
                patterns.duplicatePatternData(pat_idx)
                return f"Duplicated pattern data #{pat_idx}."
        if act == "dump_score_log":
            secs = max(1, int(round(float(value) if float(value) > 0 else 120)))
            general.dumpScoreLog(secs)
            return f"Dumped score log ({secs}s) into current pattern."
        if act == "launch_audio_editor":
            try:
                ui.launchAudioEditor(False, "", ch_idx, 0, 0)
            except TypeError:
                ui.launchAudioEditor()
            return f"Launched Edison audio editor for channel {ch_idx}."
        if act == "show_picker":
            try:
                ui.showPicker(int(value))
            except TypeError:
                ui.showPicker()
            return "Toggled FL Studio Picker panel."
        if act == "show_notification":
            msg = message.strip() or "FLAI"
            ui.showNotification(msg)
            return f"Notification shown: '{msg}'."
        return f"Error: unknown channel_groove_quantize action '{action}'."
    except Exception as e:
        return f"Flapi Error: channel_groove_quantize failed - {e}"


_VK_MAP = {
    "BACKSPACE": 0x08, "TAB": 0x09, "ENTER": 0x0D, "RETURN": 0x0D,
    "ESC": 0x1B, "ESCAPE": 0x1B, "SPACE": 0x20,
    "PGUP": 0x21, "PAGEUP": 0x21, "PGDN": 0x22, "PAGEDOWN": 0x22,
    "END": 0x23, "HOME": 0x24, "LEFT": 0x25, "UP": 0x26, "RIGHT": 0x27, "DOWN": 0x28,
    "INS": 0x2D, "INSERT": 0x2D, "DEL": 0x2E, "DELETE": 0x2E,
    "F1": 0x70, "F2": 0x71, "F3": 0x72, "F4": 0x73, "F5": 0x74, "F6": 0x75,
    "F7": 0x76, "F8": 0x77, "F9": 0x78, "F10": 0x79, "F11": 0x7A, "F12": 0x7B,
}


def _parse_hotkey(shortcut: str):
    parts = [p.strip().upper() for p in shortcut.split("+") if p.strip()]
    ctrl = alt = shift = 0
    vk = 0
    for p in parts:
        if p in ("CTRL", "CONTROL"):
            ctrl = 1
        elif p == "ALT":
            alt = 1
        elif p == "SHIFT":
            shift = 1
        elif p in _VK_MAP:
            vk = _VK_MAP[p]
        elif len(p) == 1 and ("A" <= p <= "Z" or "0" <= p <= "9"):
            vk = ord(p)
        else:
            raise ValueError(f"Unsupported key in shortcut '{shortcut}': '{p}'")
    if vk == 0:
        raise ValueError(f"No primary key specified in shortcut '{shortcut}'")
    return vk, ctrl, alt, shift


@mcp_tool
def fl_hotkey(
    shortcut: Annotated[str, "Keyboard shortcut, e.g. 'Ctrl+B', 'Ctrl+Shift+C', 'Alt+U', 'F5', 'Space', 'Delete'."],
) -> str:
    """Sends a native Windows hotkey (Ctrl/Alt/Shift + key) to the focused FL Studio window."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        vk, ctrl, alt, shift = _parse_hotkey(shortcut)
        return str(native.fl_hotkey(vk, ctrl, alt, shift))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_hotkey failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_click(
    x: Annotated[float, "X coordinate: 0.0..1.0 normalized to FL main window, or pixels if > 1.0."],
    y: Annotated[float, "Y coordinate: 0.0..1.0 normalized to FL main window, or pixels if > 1.0."],
    button: Annotated[str, "Mouse button: 'left', 'right', or 'middle'."] = "left",
    double_click: Annotated[int, "1 for double-click, 0 for single click."] = 0,
) -> str:
    """Clicks at normalized or pixel coordinates inside the FL Studio window."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        btn = button.strip().lower()
        if btn not in ("left", "right", "middle"):
            btn = "left"
        return str(native.fl_click(float(x), float(y), btn, 1 if int(double_click) else 0))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_click failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_drop_file(
    file_path: Annotated[str, "Absolute path to an audio/MIDI/preset file on disk to drop into FL Studio."],
) -> str:
    """Drops an audio or MIDI file directly into FL Studio via native Win32 WM_DROPFILES."""
    try:
        p = file_path.strip()
        if not os.path.isfile(p):
            return json.dumps({"ok": False, "error": f"File not found: {p}"}, ensure_ascii=False)
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.fl_drop_file(p))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_drop_file failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_windows_list() -> str:
    """Lists all visible FL Studio windows (hwnd, class, title, screen rect)."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err, "windows": []}, ensure_ascii=False)
        return str(native.fl_windows_info())
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_windows_list failed: {e}", "windows": []}, ensure_ascii=False)


@mcp_tool
def fl_drag(
    x1: Annotated[float, "Start X: 0.0..1.0 normalized to FL window, or pixels > 1.0."],
    y1: Annotated[float, "Start Y: 0.0..1.0 normalized to FL window, or pixels > 1.0."],
    x2: Annotated[float, "End X: 0.0..1.0 normalized to FL window, or pixels > 1.0."],
    y2: Annotated[float, "End Y: 0.0..1.0 normalized to FL window, or pixels > 1.0."],
    button: Annotated[str, "Mouse button: 'left', 'right', or 'middle'."] = "left",
    steps: Annotated[int, "Interpolation steps (2..40, default 10)."] = 10,
) -> str:
    """Drags the mouse between two points inside FL Studio (for VST knobs, sliders, and timeline dragging)."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        btn = button.strip().lower()
        if btn not in ("left", "right", "middle"):
            btn = "left"
        return str(native.fl_drag(float(x1), float(y1), float(x2), float(y2), btn, max(2, min(40, int(steps)))))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_drag failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_type_text(
    text: Annotated[str, "Unicode text to type into the focused FL Studio or VST search/input box."],
) -> str:
    """Types Unicode text directly into the focused FL Studio window or VST plugin input box."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.fl_type_text(str(text)))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_type_text failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_scroll(
    x: Annotated[float, "Cursor X: 0.0..1.0 normalized or pixels > 1.0."],
    y: Annotated[float, "Cursor Y: 0.0..1.0 normalized or pixels > 1.0."],
    delta: Annotated[int, "Wheel detents: positive=scroll up/zoom in, negative=scroll down/zoom out."] = 3,
) -> str:
    """Scrolls the mouse wheel at normalized or pixel coordinates inside FL Studio."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.fl_scroll(float(x), float(y), int(delta)))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_scroll failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_focus_window(
    query: Annotated[str, "Substring of window title or class name (e.g. 'Serum', 'Playlist', 'Mixer')."],
) -> str:
    """Finds and focuses a visible FL Studio or VST plugin window by title/class substring."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.fl_focus_window(str(query)))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_focus_window failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_load_channel_file(
    file_path: Annotated[str, "Absolute path to an audio (.wav/.mp3/.flac/.ogg) or preset (.fst) file to load directly into FL Studio."],
    target_channel: Annotated[str, "Optional existing target channel name or 1-based visual index; empty creates a new channel."] = "",
) -> str:
    """Loads an audio sample, vocal, beat, or .fst preset directly into an FL Studio channel in memory (reuses target_channel when provided)."""
    try:
        p = file_path.strip()
        if not os.path.isfile(p):
            return json.dumps({"ok": False, "error": f"File not found: {p}"}, ensure_ascii=False)
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        ch_idx = -1
        tc = str(target_channel or "").strip()
        if tc:
            indices = _get_target_channel_indices(tc)
            if indices:
                ch_idx = int(indices[0])
        try:
            return str(native.fl_load_channel_file(p, ch_idx))
        except TypeError:
            return str(native.fl_load_channel_file(p))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_load_channel_file failed: {e}"}, ensure_ascii=False)


@mcp_tool
def playlist_clip_fades(
    clip_index: Annotated[int, "0-based clip index from playlist_clips_list."],
    fade_in_ms: Annotated[float, "Fade-in duration in ms (>= 0 to set, < 0 to keep)."] = -1.0,
    fade_out_ms: Annotated[float, "Fade-out duration in ms (>= 0 to set, < 0 to keep)."] = -1.0,
    in_tension: Annotated[float, "Fade-in curve tension -1.0..+1.0 (-999 to keep)."] = -999.0,
    out_tension: Annotated[float, "Fade-out curve tension -1.0..+1.0 (-999 to keep)."] = -999.0,
    gain_db: Annotated[float, "Audio clip gain in dB (-48..+24, -999 to keep)."] = -999.0,
) -> str:
    """Sets fade-in/fade-out times, fade curve tension, and clip gain on a native Playlist clip."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        gain_lin = -1.0
        if -48.0 <= float(gain_db) <= 24.0:
            gain_lin = 10.0 ** (float(gain_db) / 20.0)
        return str(
            native.playlist_clip_fades(
                int(clip_index),
                float(fade_in_ms),
                float(fade_out_ms),
                float(in_tension),
                float(out_tension),
                float(gain_lin),
            )
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clip_fades failed: {e}"}, ensure_ascii=False)


@mcp_tool
def playlist_clip_slice(
    clip_index: Annotated[int, "0-based clip index from playlist_clips_list."],
    at_bar: Annotated[float, "1-based bar position inside the clip where it should be split into two clips."],
) -> str:
    """Slices a Playlist clip cleanly into left and right clips at the given bar position."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        split_t = _pl_bars_to_ticks(float(at_bar))
        data = json.loads(native.playlist_clip_slice(int(clip_index), split_t))
        if data.get("ok"):
            ppq = _pl_ppq()
            data["split_bar"] = round(split_t / (4.0 * ppq) + 1.0, 4)
        return json.dumps(data, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_clip_slice failed: {e}"}, ensure_ascii=False)


@mcp_tool
def mixer_automate_event(
    event_id: Annotated[int, "FL Studio REC event ID (e.g. from channels.getRecEventId or mixer track event ID)."],
    value: Annotated[int, "Target integer event value at current playback/song position."],
    flags: Annotated[int, "Event flags bitmask (default 0)."] = 0,
    smooth_speed: Annotated[int, "Smoothing speed (0 = immediate)."] = 0,
    open_editor: Annotated[int, "1 to also open FL Studio Event Editor for this event_id."] = 0,
) -> str:
    """Writes an automation/REC event value via mixer.automateEvent and optionally opens the FL Event Editor."""
    try:
        eid = int(event_id)
        val = int(value)
        mixer.automateEvent(eid, val, int(flags), int(smooth_speed), 0, 0.0416667)
        if int(open_editor) == 1:
            ui.openEventEditor(eid)
        return json.dumps(
            {"ok": True, "event_id": eid, "value": val, "editor_opened": int(open_editor) == 1},
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": f"mixer_automate_event failed: {e}"}, ensure_ascii=False)


@mcp_tool
def mixer_automate_curve(
    event_id: Annotated[int, "FL Studio REC event ID (e.g. from channels.getRecEventId or mixer track event ID)."],
    start_bar: Annotated[float, "1-based start bar (default 1.0)."] = 1.0,
    end_bar: Annotated[float, "1-based end bar (default 5.0)."] = 5.0,
    start_val: Annotated[int, "Starting event integer value (e.g. 0)."] = 0,
    end_val: Annotated[int, "Ending event integer value (e.g. 65536)."] = 65536,
    shape: Annotated[str, "Curve shape: 'linear', 'exp', 'smooth', or 'sidechain'."] = "linear",
    points: Annotated[int, "Number of automation points along the curve (2..64, default 16)."] = 16,
) -> str:
    """Writes a multi-point automation curve across Playlist bars via transport.setSongPos + mixer.automateEvent."""
    try:
        eid = int(event_id)
        n = max(2, min(64, int(points)))
        sb = max(1.0, float(start_bar))
        eb = max(sb + 0.0625, float(end_bar))
        sv = int(start_val)
        ev = int(end_val)
        shp = shape.strip().lower()
        t_start = _pl_bars_to_ticks(sb)
        t_end = _pl_bars_to_ticks(eb)
        written = 0
        for i in range(n):
            u = i / float(n - 1)
            if shp == "exp":
                w = u * u
            elif shp == "smooth":
                w = 0.5 - 0.5 * math.cos(math.pi * u)
            elif shp == "sidechain":
                phase = (u * 4.0) % 1.0
                w = phase * phase
            else:
                w = u
            tick = int(round(t_start + (t_end - t_start) * u))
            val = int(round(sv + (ev - sv) * w))
            try:
                transport.setSongPos(tick, getattr(midi, "GT_All", 1))
            except TypeError:
                transport.setSongPos(tick)
            mixer.automateEvent(eid, val, 0, 0, 0, 0.0416667)
            written += 1
        return json.dumps(
            {
                "ok": True,
                "event_id": eid,
                "shape": shp,
                "points": written,
                "start_bar": sb,
                "end_bar": eb,
            },
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": f"mixer_automate_curve failed: {e}"}, ensure_ascii=False)


@mcp_tool
def live_audio_analyze(
    duration_ms: Annotated[int, "Loopback capture duration in milliseconds (150..2500, default 800)."] = 800,
) -> str:
    """Captures live Windows audio output (WASAPI loopback) and returns Peak/RMS/LUFS, phase correlation, stereo width, and 6-band spectrum with mix diagnostics."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        raw = native.live_audio_analyze(max(150, min(2500, int(duration_ms))))
        data = json.loads(raw)
        if not data.get("ok"):
            return json.dumps(data, ensure_ascii=False)
        diag = []
        if data.get("silent"):
            diag.append("silent")
        else:
            if float(data.get("peak_db", -96.0)) >= -0.3:
                diag.append("clipping")
            if float(data.get("correlation", 1.0)) < 0.1:
                diag.append("phase_issue")
            bands = data.get("bands", {})
            mid = float(bands.get("mid_db", -96.0))
            low_mid = float(bands.get("low_mid_db", -96.0))
            sub = float(bands.get("sub_db", -96.0))
            if low_mid > mid + 6.0 and low_mid > -35.0:
                diag.append("muddy_low_mid")
            if sub < mid - 18.0 and mid > -40.0:
                diag.append("weak_sub")
        data["diagnostics"] = diag
        return json.dumps(data, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"live_audio_analyze failed: {e}"}, ensure_ascii=False)


@mcp_tool
def mixer_sidechain_route(
    source_track: Annotated[str, "Source mixer track name or 0-based visual index (e.g. '1' or 'Kick')."],
    dest_track: Annotated[str, "Destination mixer track name or 0-based visual index (e.g. '15' or '808')."],
    level: Annotated[float, "Send gain level 0.0..1.0 (0.0 = pure sidechain signal without audible audio bleed)."] = 0.0,
    active: Annotated[int, "1 to enable sidechain route, 0 to disable route."] = 1,
) -> str:
    """Configures a Mixer sidechain send from source_track to dest_track at exact level (0.0 for silent sidechain trigger)."""
    try:
        src_list = _get_target_track_indices(source_track)
        dst_list = _get_target_track_indices(dest_track)
        if not src_list:
            return json.dumps({"ok": False, "error": f"Source track '{source_track}' not found"}, ensure_ascii=False)
        if not dst_list:
            return json.dumps({"ok": False, "error": f"Destination track '{dest_track}' not found"}, ensure_ascii=False)
        src = int(src_list[0])
        dst = int(dst_list[0])
        act = 1 if int(active) != 0 else 0
        lvl = max(0.0, min(1.0, float(level)))
        mixer.setRouteTo(src, dst, act)
        if act == 1 and hasattr(mixer, "setRouteToLevel"):
            mixer.setRouteToLevel(src, dst, lvl)
        return json.dumps(
            {
                "ok": True,
                "source": src,
                "dest": dst,
                "active": act == 1,
                "level": lvl,
            },
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": f"mixer_sidechain_route failed: {e}"}, ensure_ascii=False)


@mcp_tool
def channel_cut_itself(
    target_channel: Annotated[str, "Target Channel Rack name or 1-based visual index (e.g. '808')."],
    cut_group: Annotated[int, "Cut/Cut-by group index (>= 1, or -1 for automatic Cut Itself group)."] = -1,
) -> str:
    """Enables Cut Itself (mono cut/cut-by group) on a Channel Rack sampler/808 channel so overlapping tails do not muddy the mix."""
    try:
        indices = _get_target_channel_indices(target_channel)
        if not indices:
            return json.dumps({"ok": False, "error": f"Channel '{target_channel}' not found"}, ensure_ascii=False)
        idx = int(indices[0])
        grp = (idx + 1) if int(cut_group) < 0 else max(0, int(cut_group))
        applied_events = 0
        try:
            cut_mask = getattr(midi, "REC_Chan_CutSelf", None)
            if cut_mask is not None and hasattr(channels, "getRecEventId") and hasattr(mixer, "automateEvent"):
                eid = channels.getRecEventId(idx)
                mixer.automateEvent(int(eid), int(grp), 0, 0, 0, 0.0416667)
                applied_events += 1
        except Exception:
            pass
        return json.dumps(
            {
                "ok": True,
                "channel_index": idx + 1,
                "channel_name": channels.getChannelName(idx) if hasattr(channels, "getChannelName") else str(target_channel),
                "cut_group": grp,
                "events_updated": applied_events,
            },
            ensure_ascii=False,
        )
    except Exception as e:
        return json.dumps({"ok": False, "error": f"channel_cut_itself failed: {e}"}, ensure_ascii=False)


@mcp_tool
def fl_engine_action(
    action: Annotated[str, "Native FLEngine action: 'auto_to_clip', 'merge_auto_clips', 'smart_disable', 'purge_unused_clips', 'reverse_selected_clips', 'enable_auto_crossfades', 'export_stems', 'render_all_tracks', 'render_selection', 'pitch_selected_down', 'auto_create_variants', 'switch_stretch', or 'switch_stretch_pro'."],
) -> str:
    """Invokes an IDA-verified native FL Studio engine menu/macro action directly via FLEngine_x64.dll."""
    try:
        native, err = _get_native()
        if native is None:
            return json.dumps({"ok": False, "error": err}, ensure_ascii=False)
        return str(native.fl_engine_action(str(action).strip().lower()))
    except Exception as e:
        return json.dumps({"ok": False, "error": f"fl_engine_action failed: {e}"}, ensure_ascii=False)


@mcp_tool
def playlist_automation_clip(
    event_id: Annotated[int, "FL Studio REC event ID (e.g. from channels.getRecEventId or mixer track event ID)."],
    start_bar: Annotated[float, "1-based start bar (default 1.0)."] = 1.0,
    end_bar: Annotated[float, "1-based end bar (default 5.0)."] = 5.0,
    start_val: Annotated[int, "Starting event integer value (e.g. 0)."] = 0,
    end_val: Annotated[int, "Ending event integer value (e.g. 65536)."] = 65536,
    shape: Annotated[str, "Curve shape: 'linear', 'exp', 'smooth', or 'sidechain'."] = "linear",
    points: Annotated[int, "Number of automation points along the curve (2..64, default 16)."] = 16,
) -> str:
    """Writes an automation curve and converts it into a real native Playlist Automation Clip (TMixVoiceAutomationClip)."""
    try:
        curve_raw = mixer_automate_curve(
            event_id=event_id,
            start_bar=start_bar,
            end_bar=end_bar,
            start_val=start_val,
            end_val=end_val,
            shape=shape,
            points=points,
        )
        curve_data = json.loads(curve_raw)
        if not curve_data.get("ok"):
            return curve_raw
        clip_converted = False
        clip_error = ""
        native, err = _get_native()
        if native is not None and hasattr(native, "fl_engine_action"):
            try:
                conv = json.loads(native.fl_engine_action("auto_to_clip"))
                clip_converted = bool(conv.get("ok"))
                if not clip_converted:
                    clip_error = str(conv.get("error", ""))
            except Exception as exc:
                clip_error = str(exc)
        curve_data["clip_converted"] = clip_converted
        if clip_error:
            curve_data["clip_error"] = clip_error
        return json.dumps(curve_data, ensure_ascii=False)
    except Exception as e:
        return json.dumps({"ok": False, "error": f"playlist_automation_clip failed: {e}"}, ensure_ascii=False)
