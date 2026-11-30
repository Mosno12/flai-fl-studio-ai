import json
import os
import sys
import types
import unittest
from typing import get_type_hints

EXT_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', 'fl-mcp-ext', 'MCPTools_ext.py'))


def build_stubs():
    log = []

    class Dummy:
        pass

    plugins = types.ModuleType('plugins')
    plugins.nextPreset = lambda idx, slot=-1: log.append(('nextPreset', idx, slot))
    plugins.prevPreset = lambda idx, slot=-1: log.append(('prevPreset', idx, slot))
    plugins.getPluginName = lambda idx, slot=-1: 'FLEX'
    plugins.getPresetCount = lambda idx, slot=-1: 64

    patterns = types.ModuleType('patterns')
    state = {'cur': 1, 'names': {1: 'Pattern 1'}, 'loop_mode': 0, 'rec': False, 'muted': {}, 'solo': {}, 'sel': {}, 'stereo': 0.0, 'armed': False, 'slots': True}
    patterns.patternNumber = lambda: state['cur']
    patterns.patternCount = lambda: len(state['names'])
    patterns.getPatternName = lambda p: state['names'].get(p, f'Pattern {p}')
    patterns.setPatternName = lambda p, n: state['names'].__setitem__(p, n)
    patterns.setPatternColor = lambda p, c: log.append(('setPatternColor', p, c))
    patterns.getPatternLength = lambda p: 16
    patterns.setPatternLength = lambda p, l: log.append(('setPatternLength', p, l))
    patterns.isPatternDefault = lambda p: p not in state['names']
    def jump_pat(p):
        state['cur'] = p
        state['names'].setdefault(p, f'Pattern {p}')
    patterns.jumpToPattern = jump_pat
    patterns.findFirstNextEmptyPat = lambda flags=0: max(state['names'].keys()) + 1
    def clone_pat():
        nxt = max(state['names'].keys()) + 1
        state['names'][nxt] = state['names'][state['cur']] + ' (2)'
        state['cur'] = nxt
    patterns.clonePattern = clone_pat
    patterns.clearPattern = lambda p: log.append(('clearPattern', p))
    patterns.duplicatePatternData = lambda src, dst=0: log.append(('duplicatePatternData', src, dst))

    playlist = types.ModuleType('playlist')
    playlist.isTrackMuted = lambda tr: state['muted'].get(tr, False)
    playlist.muteTrack = lambda tr, v=None: state['muted'].__setitem__(tr, not state['muted'].get(tr, False) if v is None else bool(v))
    playlist.isTrackSolo = lambda tr: state['solo'].get(tr, False)
    playlist.soloTrack = lambda tr, v=None: state['solo'].__setitem__(tr, not state['solo'].get(tr, False) if v is None else bool(v))
    playlist.isTrackSelected = lambda tr: state['sel'].get(tr, False)
    playlist.selectTrack = lambda tr: state['sel'].__setitem__(tr, not state['sel'].get(tr, False))
    playlist.getTrackName = lambda tr: f'Track {tr}'

    transport = types.ModuleType('transport')
    transport.getLoopMode = lambda: state['loop_mode']
    transport.setLoopMode = lambda: state.__setitem__('loop_mode', 1 - state['loop_mode'])
    transport.setSongPos = lambda p, m=0: log.append(('setSongPos', p, m))
    transport.isRecording = lambda: state['rec']
    transport.record = lambda: state.__setitem__('rec', not state['rec'])

    arrangement = types.ModuleType('arrangement')
    arrangement.addAutoTimeMarker = lambda t, n='': log.append(('addMarker', t, n))
    arrangement.jumpToMarker = lambda d, s=False: log.append(('jumpMarker', d, s))
    arrangement.getMarkerName = lambda i=0: 'Hook'
    arrangement.selectionSet = lambda s, e: log.append(('selectionSet', s, e))
    arrangement.selectionClear = lambda: log.append(('selectionClear',))

    mixer = types.ModuleType('mixer')
    mixer.setTrackStereoSep = lambda idx, val: state.__setitem__('stereo', val)
    mixer.getTrackStereoSep = lambda idx: state['stereo']
    mixer.isTrackArmed = lambda idx: state['armed']
    mixer.armTrack = lambda idx: state.__setitem__('armed', not state['armed'])
    mixer.isTrackSlotsEnabled = lambda idx: state['slots']
    mixer.enableTrackSlots = lambda idx, v=None: state.__setitem__('slots', not state['slots'] if v is None else bool(v))
    mixer.getTrackPeaks = lambda idx, mode=2: 0.42
    mixer.getTrackName = lambda idx: 'Master' if idx == 0 else f'Insert {idx}'
    mixer.trackCount = lambda: 32
    mixer.setEqGain = lambda idx, b, g: state.__setitem__(('eqg', b), g)
    mixer.getEqGain = lambda idx, b: state.get(('eqg', b), 0.0)
    mixer.setEqFrequency = lambda idx, b, f: state.__setitem__(('eqf', b), f)
    mixer.getEqFrequency = lambda idx, b: state.get(('eqf', b), 0.5)
    mixer.setEqBandwidth = lambda idx, b, bw: state.__setitem__(('eqbw', b), bw)
    mixer.getEqBandwidth = lambda idx, b: state.get(('eqbw', b), 0.5)
    mixer.isTrackRevPolarity = lambda idx: state.get('rev_pol', False)
    mixer.revTrackPolarity = lambda idx, v=None: state.__setitem__('rev_pol', not state.get('rev_pol', False) if v is None else bool(v))
    mixer.isTrackSwapChannels = lambda idx: state.get('swap_ch', False)
    mixer.swapTrackChannels = lambda idx, v=None: state.__setitem__('swap_ch', not state.get('swap_ch', False) if v is None else bool(v))
    mixer.setPluginMixLevel = lambda tr, sl, lvl: state.__setitem__(('fx_mix', tr, sl), lvl)
    mixer.getPluginMixLevel = lambda tr, sl: state.get(('fx_mix', tr, sl), 1.0)
    mixer.setPluginMuteState = lambda tr, sl, m: state.__setitem__(('fx_mute', tr, sl), bool(m))
    mixer.getPluginMuteState = lambda tr, sl: state.get(('fx_mute', tr, sl), False)
    mixer.setRouteTo = lambda src, dst, act: log.append(('setRouteTo', src, dst, act))
    mixer.setRouteToLevel = lambda src, dst, lvl: log.append(('setRouteToLevel', src, dst, lvl))
    mixer.automateEvent = lambda *a: log.append(('automateEvent', a))

    ui = types.ModuleType('ui')
    for fn in ('copy', 'paste', 'cut', 'delete', 'enter', 'escape'):
        setattr(ui, fn, lambda name=fn: log.append(('ui', name)))
    ui.showWindow = lambda wid: log.append(('showWindow', wid))
    ui.setFocused = lambda wid: log.append(('setFocused', wid))
    ui.setSnapMode = lambda m: log.append(('setSnapMode', m))
    ui.horZoom = lambda d: log.append(('horZoom', d))
    ui.verZoom = lambda d: log.append(('verZoom', d))
    ui.launchAudioEditor = lambda *a: log.append(('launchAudioEditor', a))
    ui.showPicker = lambda *a: log.append(('showPicker', a))
    ui.showNotification = lambda msg: log.append(('showNotification', msg))
    ui.openEventEditor = lambda eid: log.append(('openEventEditor', eid))

    general = types.ModuleType('general')
    general.getRecPPQ = lambda: 96
    general.undoUp = lambda: log.append(('undoUp',))
    general.undoDown = lambda: log.append(('undoDown',))
    general.setNumerator = lambda n: log.append(('setNumerator', n))
    general.setDenominator = lambda d: log.append(('setDenominator', d))
    general.dumpScoreLog = lambda s: log.append(('dumpScoreLog', s))

    transport.globalTransport = lambda cmd, v: log.append(('globalTransport', cmd, v))

    midi = types.ModuleType('midi')
    midi.widMixer = 0
    midi.widChannelRack = 1
    midi.widPlaylist = 2
    midi.widPianoRoll = 3
    midi.widBrowser = 4
    midi.FPT_Metronome = 110

    channels = types.ModuleType('channels')
    channels.setChannelPitch = lambda idx, p: state.__setitem__('ch_pitch', p)
    channels.getChannelPitch = lambda idx: state.get('ch_pitch', 0.0)
    channels.showEditor = lambda idx, s=1: log.append(('showEditor', idx, s))
    channels.focusEditor = lambda idx: log.append(('focusEditor', idx))
    channels.showCSForm = lambda idx, s=1: log.append(('showCSForm', idx, s))
    channels.midiNoteOn = lambda idx, note, vel: log.append(('midiNoteOn', idx, note, vel))
    channels.getChannelName = lambda idx: '808' if idx == 0 else f'Ch {idx+1}'
    channels.selectedChannel = lambda: 0
    channels.getSwing = lambda: state.get('swing', 0.0)
    channels.setSwing = lambda v: state.__setitem__('swing', float(v))
    channels.quickQuantize = lambda idx, *a: log.append(('quickQuantize', idx))

    ilmcp = types.ModuleType('ilmcp')
    ilmcp.addEffect = lambda plug, tr, sl: log.append(('addEffect', plug, tr, sl))

    return {
        'plugins': plugins,
        'patterns': patterns,
        'playlist': playlist,
        'transport': transport,
        'arrangement': arrangement,
        'mixer': mixer,
        'ui': ui,
        'general': general,
        'midi': midi,
        'channels': channels,
        'ilmcp': ilmcp,
    }, log


class TestMcpExtension(unittest.TestCase):
    def test_all_15_extended_tools_register_and_execute(self):
        stubs, log = build_stubs()
        saved = {k: sys.modules.get(k) for k in stubs}
        sys.modules.update(stubs)
        try:
            ns = {
                '__name__': '__main__',
                '__file__': EXT_PATH,
                '_FLAI_TEST_SKIP_ORIG': True,
                '_resolve_plugin_target': lambda t, s: (0, 'channel' if s == -1 else 'mixer', s),
                '_get_target_track_indices': lambda t: [0 if str(t).lower() == 'master' else 1],
                '_get_target_channel_indices': lambda t: [0],
                '_parse_colour': lambda c: 0xFF8C38,
                'WINDOW_NAME_TO_INDEX': {
                    'mixer': 0,
                    'channel rack': 1,
                    'playlist': 2,
                    'piano roll': 3,
                    'browser': 4,
                },
            }
            with open(EXT_PATH, 'r', encoding='utf-8') as fh:
                code = compile(fh.read(), EXT_PATH, 'exec')
            exec(code, ns)

            expected = [
                'plugin_preset_next',
                'plugin_preset_prev',
                'plugin_preset_info',
                'pattern_list',
                'pattern_select',
                'pattern_create',
                'pattern_clone',
                'transport_mode',
                'transport_record',
                'playlist_track_control',
                'arrangement_marker_add',
                'arrangement_marker_jump',
                'arrangement_selection',
                'mixer_track_advanced',
                'ui_action',
                'mixer_eq_set',
                'mixer_phase_stereo',
                'mix_meters',
                'channel_advanced',
                'project_grid_transport',
                'playlist_clips_list',
                'playlist_clip_add',
                'playlist_clip_move',
                'playlist_clip_delete',
                'mixer_fx_control',
                'channel_groove_quantize',
                'fl_hotkey',
                'fl_click',
                'fl_drop_file',
                'fl_windows_list',
                'fl_drag',
                'fl_type_text',
                'fl_scroll',
                'fl_focus_window',
                'fl_load_channel_file',
                'playlist_clip_fades',
                'playlist_clip_slice',
                'mixer_automate_event',
                'mixer_automate_curve',
                'live_audio_analyze',
            ]
            for name in expected:
                fn = ns[name]
                self.assertTrue(getattr(fn, '_is_mcp_tool', False), f'{name} missing _is_mcp_tool')
                hints = get_type_hints(fn, include_extras=True)
                self.assertIsInstance(hints, dict)

            self.assertIn('FLEX', ns['plugin_preset_next']('Lead', -1, 2))
            self.assertIn('FLEX', ns['plugin_preset_prev']('Lead', -1, 1))
            self.assertIn('preset_count=64', ns['plugin_preset_info']('Lead', -1))
            self.assertIn('Pattern 1', ns['pattern_list']())
            self.assertIn("Created & selected pattern #2 ('Hook')", ns['pattern_create']('Hook', '#ff8c38', 32))
            self.assertIn('Cloned pattern #2 -> #3', ns['pattern_clone']('Hook Alt'))
            self.assertIn('Selected pattern #1', ns['pattern_select'](1))
            self.assertIn("'song'", ns['transport_mode']('song', 5))
            self.assertIn('ON', ns['transport_record']('on'))
            self.assertIn('mute=True', ns['playlist_track_control'](1, mute=1, solo=0, select=1))
            self.assertIn("marker 'Verse' at bar 9", ns['arrangement_marker_add']('Verse', 9))
            self.assertIn('delta=1', ns['arrangement_marker_jump'](1))
            self.assertIn('bars 5..13', ns['arrangement_selection'](5, 13))
            self.assertIn('stereo_sep=0.5', ns['mixer_track_advanced']('1', stereo_separation=0.5, arm=1, fx_enabled=0))
            self.assertIn("Focused FL window 'playlist'", ns['ui_action']('focus_playlist'))
            self.assertIn("Executed ui_action 'copy'", ns['ui_action']('copy'))
            self.assertIn('EQ band 1: gain=0.25', ns['mixer_eq_set']('1', band=1, gain=0.25, freq=0.6, bandwidth=0.4))
            self.assertIn('rev_polarity=True, swap_lr=True', ns['mixer_phase_stereo']('1', reverse_polarity=1, swap_channels=1))
            self.assertIn('peak=0.42', ns['mix_meters'](4))
            self.assertIn('pitch=0.25', ns['channel_advanced']('808', pitch=0.25, open_editor=1, preview_note=60, velocity=110))
            self.assertIn('metronome=toggled', ns['project_grid_transport'](snap_mode=2, hor_zoom=1, numerator=3, denominator=4, metronome=1))

            # Pure clip encoding/decoding math
            self.assertEqual(ns['_pl_track_to_internal'](1), 499)
            self.assertEqual(ns['_pl_internal_to_track'](499), 1)
            pat_id = ns['_pl_encode_pattern_id'](3)
            self.assertEqual(ns['_pl_decode_clip_id'](pat_id), ('pattern', 3))
            ch_id = ns['_pl_encode_channel_id'](12)
            self.assertEqual(ns['_pl_decode_clip_id'](ch_id), ('channel', 12))
            self.assertEqual(ns['_pl_decode_clip_id'](0xFFFFFFFF), ('deleted', 0))

            # Native playlist tools fail safely with JSON outside FL Studio process
            for res_str in (
                ns['playlist_clips_list'](),
                ns['playlist_clip_add'](1, 1.0, 4.0, pattern=1),
                ns['playlist_clip_move'](0, new_track=2, new_position_bars=5.0),
                ns['playlist_clip_delete'](0),
            ):
                parsed = json.loads(res_str)
                self.assertFalse(parsed['ok'])
                self.assertIn('FLEngine_x64.dll', parsed['error'])

            # mixer_fx_control
            self.assertIn('mix_level=0.35', ns['mixer_fx_control'](1, 2, 'set_mix', mix_level=0.35))
            self.assertIn('muted=True', ns['mixer_fx_control'](1, 2, 'set_mute', muted=1))
            self.assertIn('mix_level=0.35, muted=True', ns['mixer_fx_control'](1, 2, 'info'))
            self.assertIn('Removed FX slot 2', ns['mixer_fx_control'](1, 2, 'remove'))
            self.assertIn(('addEffect', '', 1, 1), log)

            # channel_groove_quantize
            self.assertIn('Set swing=0.45', ns['channel_groove_quantize']('set_swing', value=0.45))
            self.assertIn('Swing: 0.45', ns['channel_groove_quantize']('get_swing'))
            self.assertIn('Quick-quantized channel 0', ns['channel_groove_quantize']('quick_quantize', channel=0))
            self.assertIn('Cleared pattern #1', ns['channel_groove_quantize']('clear_pattern', pattern=1))
            self.assertIn('Duplicated pattern data #1', ns['channel_groove_quantize']('duplicate_pattern_data', pattern=1))
            self.assertIn('Dumped score log (60s)', ns['channel_groove_quantize']('dump_score_log', value=60))
            self.assertIn('Launched Edison', ns['channel_groove_quantize']('launch_audio_editor', channel=0))
            self.assertIn('Toggled FL Studio Picker', ns['channel_groove_quantize']('show_picker'))
            self.assertIn("Notification shown: 'Beat ready'", ns['channel_groove_quantize']('show_notification', message='Beat ready'))

            # _parse_hotkey and native Win32 helpers
            self.assertEqual(ns['_parse_hotkey']('Ctrl+Shift+C'), (ord('C'), 1, 0, 1))
            self.assertEqual(ns['_parse_hotkey']('F5'), (0x74, 0, 0, 0))
            win_info = json.loads(ns['fl_windows_list']())
            self.assertTrue(win_info['ok'])
            drop_missing = json.loads(ns['fl_drop_file'](r'C:\nonexistent\vocal.wav'))
            self.assertFalse(drop_missing['ok'])
            self.assertIn('File not found', drop_missing['error'])
            focus_missing = json.loads(ns['fl_focus_window']('NonexistentVstXYZ'))
            self.assertFalse(focus_missing['ok'])

            for res_str in (
                ns['fl_load_channel_file'](EXT_PATH, '808'),
                ns['playlist_clip_fades'](0, fade_in_ms=25.0, fade_out_ms=50.0, gain_db=-3.0),
                ns['playlist_clip_slice'](0, 5.0),
                ns['fl_engine_action']('smart_disable'),
            ):
                parsed = json.loads(res_str)
                self.assertFalse(parsed['ok'])
                self.assertIn('FLEngine_x64.dll', parsed['error'])

            clip_auto = json.loads(ns['playlist_automation_clip'](1234, start_bar=1.0, end_bar=5.0, points=6))
            self.assertTrue(clip_auto['ok'])
            self.assertFalse(clip_auto['clip_converted'])

            auto_res = json.loads(ns['mixer_automate_event'](1234, 65536, flags=0, smooth_speed=10, open_editor=1))
            self.assertTrue(auto_res['ok'])
            self.assertTrue(auto_res['editor_opened'])
            self.assertIn(('openEventEditor', 1234), log)

            curve_res = json.loads(ns['mixer_automate_curve'](1234, start_bar=1.0, end_bar=5.0, start_val=0, end_val=65536, shape='smooth', points=8))
            self.assertTrue(curve_res['ok'])
            self.assertEqual(curve_res['points'], 8)

            live_res = json.loads(ns['live_audio_analyze'](200))
            self.assertTrue(live_res['ok'])
            self.assertIn('lufs_approx', live_res)
            self.assertIn('bands', live_res)

            sc_res = json.loads(ns['mixer_sidechain_route']('1', '15', level=0.0, active=1))
            self.assertTrue(sc_res['ok'])
            self.assertEqual(sc_res['level'], 0.0)
            self.assertIn(('setRouteTo', 1, 1, 1), log)

            cut_res = json.loads(ns['channel_cut_itself']('808', cut_group=5))
            self.assertTrue(cut_res['ok'])
            self.assertEqual(cut_res['cut_group'], 5)
        finally:
            for k, old in saved.items():
                if old is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = old

    def test_loads_in_python312_subinterpreter(self):
        try:
            import _xxsubinterpreters as sub
        except ImportError:
            self.skipTest('_xxsubinterpreters not available on this Python')

        ext_dir = os.path.dirname(EXT_PATH)
        ext_pyc = os.path.abspath(os.path.join(ext_dir, 'MCPTools.pyc'))
        orig_backup = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'flai', 'backups', 'MCPTools.pyc.orig')
        has_orig = os.path.isfile(orig_backup)
        script = f"""
import json, marshal, os, sys, types

sys.path.insert(0, {ext_dir!r})
import _flai_native

for name in ('arrangement', 'channels', 'device', 'general', 'ilmcp', 'launchMapPages', 'midi', 'mixer', 'patterns', 'playlist', 'plugins', 'screen', 'transport', 'ui'):
    m = types.ModuleType(name)
    m.widMixer = 0
    m.widChannelRack = 1
    m.widPlaylist = 2
    m.widPianoRoll = 3
    m.widBrowser = 4
    sys.modules[name] = m

main_mod = sys.modules['__main__']
main_mod.__file__ = {EXT_PATH!r}
main_mod._resolve_plugin_target = lambda t, s: (0, 'channel', s)
main_mod._get_target_track_indices = lambda t: [1]
main_mod._get_target_channel_indices = lambda t: [0]
main_mod._parse_colour = lambda c: 0xFF8C38
main_mod.WINDOW_NAME_TO_INDEX = {{'playlist': 2}}

if not {has_orig!r}:
    main_mod._FLAI_TEST_SKIP_ORIG = True
    with open({EXT_PATH!r}, 'r', encoding='utf-8') as fh:
        exec(compile(fh.read(), {EXT_PATH!r}, 'exec'), main_mod.__dict__)
else:
    with open({ext_pyc!r}, 'rb') as fh:
        fh.read(16)
        code = marshal.load(fh)
    exec(code, main_mod.__dict__)
    tools = json.loads(main_mod.get_mcp_tools_json())
    assert len(tools) == 92, f'Expected 92 tools, got {{len(tools)}}'

res = json.loads(main_mod.playlist_clips_list())
assert res['ok'] is False
assert 'FLEngine_x64.dll' in res['error'], res
wins = json.loads(main_mod.fl_windows_list())
assert wins['ok'] is True, wins
"""
        for _ in range(2):
            interp = sub.create()
            try:
                sub.run_string(interp, script)
            finally:
                sub.destroy(interp)


if __name__ == '__main__':
    unittest.main()
