"""Read, edit, export, and preview the actual four-string score data."""
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import textwrap
from pathlib import Path

from .music import chord_shapes


def read_tab(path: Path) -> dict:
    import guitarpro

    song = guitarpro.parse(str(path))
    track = song.tracks[0]
    seconds_per_tick = 60 / song.tempo / 960
    tuning = {string.number: string.value for string in track.strings}
    bars = []
    for measure in track.measures:
        start = (measure.header.start - 960) * seconds_per_tick
        beats = []
        for index, beat in enumerate(measure.voices[0].beats):
            notes = [{'string': note.string, 'fret': note.value, 'pitch': tuning[note.string] + note.value,
                      'index': note_index, 'tie': note.type == guitarpro.NoteType.tie}
                     for note_index, note in enumerate(beat.notes)]
            beats.append({'index': index, 'start': round((beat.start - 960) * seconds_per_tick, 4),
                          'duration': round(beat.duration.time * seconds_per_tick, 4),
                          'value': beat.duration.value, 'notes': notes})
        bars.append({'index': measure.number, 'start': round(start, 4),
                     'duration': round(measure.length * seconds_per_tick, 4), 'beats': beats})
    return {'bpm': song.tempo, 'strings': ['A', 'E', 'C', 'G'], 'bars': bars,
            'notes': sum(len(beat['notes']) for bar in bars for beat in bar['beats'])}


def change_fret(path: Path, bar_number: int, beat_index: int, note_index: int, fret: int, maximum: int) -> None:
    import guitarpro

    if not 0 <= fret <= maximum:
        raise ValueError(f'这一谱式只支持 0–{maximum} 品')
    song = guitarpro.parse(str(path))
    measure = song.tracks[0].measures[bar_number - 1]
    beat = measure.voices[0].beats[beat_index]
    note = beat.notes[note_index]
    positive_frets = [n.value for n in beat.notes if n is not note and n.value > 0]
    if fret > 0:
        positive_frets.append(fret)
    if positive_frets and max(positive_frets) - min(positive_frets) > 4:
        raise ValueError('同时按弦的手指跨度超过 4 品')
    note.value = fret
    temporary = path.with_name(path.stem + '.editing.gp5')
    guitarpro.write(song, str(temporary), version=(5, 1, 0))
    temporary.replace(path)


def _tab_events(tab: dict) -> list:
    events, previous = [], {}
    for bar in tab['bars']:
        for beat in bar['beats']:
            for note in beat['notes']:
                if note['tie'] and note['string'] in previous:
                    event = events[previous[note['string']]]
                    event[1] = max(event[1], beat['start'] + beat['duration'] - event[0])
                    continue
                previous[note['string']] = len(events)
                events.append([beat['start'], beat['duration'], note['pitch']])
    return events


def write_tab_midi(tab: dict, target: Path) -> None:
    import pretty_midi

    midi = pretty_midi.PrettyMIDI(initial_tempo=tab['bpm'])
    instrument = pretty_midi.Instrument(24)
    for start, duration, pitch in _tab_events(tab):
        instrument.notes.append(pretty_midi.Note(velocity=75, pitch=pitch, start=start, end=start + max(.04, duration)))
    midi.instruments.append(instrument)
    with tempfile.TemporaryDirectory(dir=target.parent) as workspace:
        staged = Path(workspace) / target.name
        midi.write(str(staged))
        staged.replace(target)


# Keep the live MP3 intact until the replacement is fully encoded.
_PREVIEW_LOCK = threading.Lock()
_BANK = Path(__file__).resolve().parents[1] / 'vendor' / 'ukulele' / 'ukulele.sfz'


def render_preview(midi: Path) -> Path:
    """Render an existing MIDI file with the bundled FreePats SFZ, once per revision."""
    import imageio_ffmpeg

    target = midi.with_suffix('.ukulele-v1.mp3')
    with _PREVIEW_LOCK:
        revision = midi.stat().st_mtime_ns
        if target.exists() and target.stat().st_size and target.stat().st_mtime_ns >= revision:
            return target
        renderer = os.environ.get('XIANPU_SFIZZ_RENDER')
        if not renderer and os.name == 'nt':
            executable = _BANK.parents[1] / 'sfizz' / 'sfizz_render.exe'
            if executable.is_file():
                renderer = str(executable)
        renderer = renderer or shutil.which('sfizz_render') or shutil.which('sfizz-render')
        if not renderer or not _BANK.is_file():
            raise ValueError('示范音色未安装，请检查 sfizz_render 和 FreePats 音色包')
        with tempfile.TemporaryDirectory(dir=midi.parent) as workspace:
            wave = Path(workspace) / 'preview.wav'
            encoded = Path(workspace) / 'preview.mp3'
            try:
                subprocess.run([renderer, '--sfz', str(_BANK), '--midi', str(midi.resolve()),
                                '--wav', str(wave), '--samplerate', '44100', '--quality', '6'],
                               check=True, timeout=180, stdout=subprocess.DEVNULL)
                subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error',
                                '-i', str(wave), '-c:a', 'libmp3lame', '-b:a', '192k', str(encoded)],
                               check=True, timeout=120)
            except (OSError, subprocess.SubprocessError) as error:
                raise ValueError('尤克里里示范渲染失败，请检查 MIDI 文件和音色包') from error
            # An edit during rendering must invalidate this preview on the next request.
            os.utime(encoded, ns=(revision, revision))
            encoded.replace(target)
    return target


def _font():
    from matplotlib.font_manager import FontProperties

    paths = (os.environ.get('XIANPU_CJK_FONT'), 'C:/Windows/Fonts/msyh.ttc',
             '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc')
    for path in paths:
        if path and Path(path).is_file():
            return FontProperties(fname=path)
    return FontProperties(family='sans-serif')


def render_chord_pdf(title: str, bpm: float, key: str, chords: list[dict], target: Path) -> None:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    shapes, font = chord_shapes(), _font()
    page_count = max(1, math.ceil(len(chords) / 40))
    def timestamp(value):
        return f'{int(value // 60):02d}:{value % 60:04.1f}'
    with PdfPages(target) as pdf:
        for page in range(page_count):
            fig = plt.figure(figsize=(11.69, 8.27), facecolor='white')
            fig.text(.055, .93, f'{title} · 尤克里里和弦谱', fontproperties=font, fontsize=22, color='#263b38')
            fig.text(.055, .88, f'{key}   /   {bpm:g} BPM   /   G C E A   /   高 G 调弦',
                     fontproperties=font, fontsize=11, color='#61706d')
            rows = chords[page * 40:(page + 1) * 40]
            for column in range(2):
                x = .055 + column * .48
                for offset, label in [(0, '时间范围'), (.21, '和弦'), (.30, 'G C E A')]:
                    fig.text(x + offset, .81, label, fontproperties=font, fontsize=10, color='#61706d')
                for index, chord in enumerate(rows[column * 20:(column + 1) * 20]):
                    y = .778 - index * .034
                    fig.text(x, y, f"{timestamp(chord['start'])} - {timestamp(chord['end'])}", family='monospace', fontsize=10)
                    fig.text(x + .21, y, chord['chord'], fontsize=11, weight='bold')
                    fig.text(x + .30, y, ' '.join(map(str, shapes[chord['chord']])), family='monospace', fontsize=11)
                    fig.add_artist(plt.Line2D([x, x + .42], [y - .01, y - .01], color='#d9dfdd', linewidth=.4))
            fig.text(.945, .055, f'{page + 1}/{page_count}', ha='right', fontsize=9, color='#61706d')
            pdf.savefig(fig)
            plt.close(fig)


def render_tab_pdf(title: str, tab: dict, target: Path) -> None:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    bars, font = tab['bars'], _font()
    bars_per_page = 16
    with PdfPages(target) as pdf:
        for first in range(0, len(bars), bars_per_page):
            fig, ax = plt.subplots(figsize=(11.69, 8.27), facecolor='white')
            ax.set_axis_off()
            ax.set_xlim(0, 1)
            ax.set_ylim(0, 1)
            fig.text(.07, .942, title, fontproperties=font, fontsize=22, color='#263b38')
            fig.text(.07, .894, f"{tab['bpm']} BPM   ·   4/4   ·   A E C G", fontsize=11, color='#61706d')
            for pos, bar in enumerate(bars[first:first + bars_per_page]):
                row, col = divmod(pos, 4)
                x, top, width, gap = .047 + col * .238, .91 - row * .23, .226, .023
                ax.text(x, top + .043, str(bar['index']), color='#61706d', fontsize=8)
                for string in range(1, 5):
                    y = top - (string - 1) * gap
                    ax.plot([x, x + width], [y, y], color='#61706d', lw=.65)
                    if col == 0:
                        ax.text(x - .013, y, tab['strings'][string - 1], ha='right', va='center', fontsize=8)
                ax.plot([x, x], [top, top - 3 * gap], color='#61706d', lw=.8)
                ax.plot([x + width, x + width], [top, top - 3 * gap], color='#61706d', lw=.8)
                for beat in bar['beats']:
                    relative = max(0, (beat['start'] - bar['start']) / max(bar['duration'], .001))
                    note_x = x + .009 + relative * (width - .02)
                    for note in beat['notes']:
                        ax.text(note_x, top - (note['string'] - 1) * gap, str(note['fret']),
                                ha='center', va='center', fontsize=8, weight='bold',
                                bbox={'facecolor': 'white', 'edgecolor': 'none', 'pad': .4})
                    if beat['notes']:
                        ax.text(note_x, top - .101, f"♪" if beat['value'] >= 8 else '♩',
                                ha='center', fontsize=8, color='#61706d')
            fig.text(.95, .055, f'{first // bars_per_page + 1}/{math.ceil(len(bars) / bars_per_page)}', ha='right', fontsize=9)
            pdf.savefig(fig)
            plt.close(fig)


SECTION_LABELS = {'intro': '前奏', 'interlude': '间奏', 'outro': '尾奏'}
LYRICS_PDF = 'lyrics-playing.pdf'
LYRIC_UNIT = re.compile(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[^\W_]")


def singalong_ranges(lyrics: list, sections: list, duration: float) -> list[dict]:
    labels = {label: kind for kind, label in SECTION_LABELS.items()}
    entries = []
    for line in lyrics:
        text = line['text'].strip('【】[]（）() ')
        kind = labels.get(text, 'lyric')
        entries.append({**line, 'kind': kind})
    for section in sections:
        start, end = section['start'], section['end']
        if any(start <= line['start'] < end for line in entries):
            continue
        entries.append({**section, 'text': SECTION_LABELS[section['kind']]})
    entries.sort(key=lambda entry: entry['start'])
    timeline = []
    for index, entry in enumerate(entries):
        next_start = entries[index + 1]['start'] if index + 1 < len(entries) else duration
        end = min(entry.get('end', next_start), next_start)
        if end > entry['start']:
            timeline.append({**entry, 'end': end})
    return timeline


def lyric_parts(line: dict, chords: list) -> list[dict]:
    """Place each detected chord change above the nearest sung unit."""
    text, start, end = line['text'], line['start'], line['end']
    units = [match.start() for match in LYRIC_UNIT.finditer(text)] or [0]
    onsets = [start + (end - start) * index / len(units) for index in range(len(units))]
    for word in line.get('words', []):
        indexes = [index for index, offset in enumerate(units) if word['offset'] <= offset < word['limit']]
        for position, index in enumerate(indexes):
            time = word['start'] + (word['end'] - word['start']) * position / len(indexes)
            onsets[index] = min(end, max(start, time))

    active = next((chord for chord in reversed(chords) if chord['start'] <= start < chord['end']), None)
    changes = ([active] if active else []) + [chord for chord in chords if start < chord['start'] < end]
    anchors = {0: []}
    previous = None
    for chord in changes:
        name = chord['chord']
        if previous and name == previous['chord'] and chord['start'] <= previous['end'] + .001:
            previous['end'] = min(end, chord['end'])
            continue
        time = max(start, chord['start'])
        offset = 0 if time == start else units[min(range(len(units)), key=lambda index: abs(onsets[index] - time))]
        previous = {'chord': name, 'start': time, 'end': min(end, chord['end']), 'attack': chord['start'] >= start}
        anchors.setdefault(offset, []).append(previous)

    offsets = sorted(anchors)
    return [{'text': text[offset:stop], 'chords': anchors[offset]} for offset, stop in zip(offsets, offsets[1:] + [len(text)])]


def section_tab(section: dict, score: dict) -> dict | None:
    for variant in ('fingerstyle', 'melody'):
        tab = score.get(variant)
        if not tab:
            continue
        bars = []
        for bar in tab['bars']:
            start = max(bar['start'], section['start'])
            end = min(bar['start'] + bar['duration'], section['end'])
            if end <= start:
                continue
            beats = [beat for beat in bar['beats'] if start <= beat['start'] < end]
            bars.append({**bar, 'start': start, 'duration': end - start, 'beats': beats})
        if any(beat['notes'] for bar in bars for beat in bar['beats']):
            return {'strings': tab['strings'], 'bars': bars}
    return None


def singalong_score(score: dict, duration: float) -> list[dict]:
    timeline = singalong_ranges(score.get('lyrics', []), score.get('instrumentalSections', []), duration)
    previous_kind = None
    for row in timeline:
        kind = row['kind']
        if kind == 'lyric':
            row['parts'] = lyric_parts(row, score['chords'])
            row['sweep'] = previous_kind != 'lyric'
        else:
            row['tab'] = section_tab(row, score)
        previous_kind = kind
    return timeline


def render_lyrics_pdf(title: str, bpm: float, key: str, lyrics: list, chords: list, target: Path) -> None:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages
    from matplotlib.font_manager import FontProperties
    from matplotlib.textpath import TextToPath

    font = _font()
    font.set_size(11)
    chord_font = FontProperties(size=11, weight='bold')
    metric = TextToPath()
    page_width = 8.27 * 72
    left, right = 45, page_width - 45
    page_height = 11.69 * 72

    def width(text, properties):
        return metric.get_text_width_height_descent(text, properties, False)[0]

    pages = [[]]
    x, y = left, 720

    def next_row(height):
        nonlocal x, y
        x, y = left, y - height
        if y < 75:
            pages.append([])
            y = 720

    def text_cell(names, text):
        nonlocal x
        advance = max(width(text, font), width(names, chord_font) + 4 if names else 0)
        if x > left and x + advance > right:
            next_row(29)
        pages[-1].append(('text', x, y, names, text))
        x += advance

    bar_width = (right - left) / 4
    for line in lyrics:
        if line['kind'] != 'lyric':
            if x > left:
                next_row(30)
            tab = line.get('tab')
            title_text = SECTION_LABELS[line['kind']] + ' · 拨弦'
            if not tab:
                title_text += '（此段暂无四线谱）'
            text_cell('', title_text)
            next_row(31)
            if tab:
                for i, bar in enumerate(tab['bars']):
                    if i % 4 == 0 and y < 120:
                        next_row(50)
                    pages[-1].append(('tab', left + i % 4 * bar_width, y, bar, tab['strings']))
                    if i % 4 == 3 or i == len(tab['bars']) - 1:
                        next_row(62)
            continue

        if line.get('sweep'):
            text_cell('', '↓ 进入扫弦  ')
        for part in line['parts']:
            names = '  '.join(change['chord'] + (' ↓' if change['attack'] else '') for change in part['chords'])
            texts = textwrap.wrap(part['text'], width=35, drop_whitespace=False) or ['']
            labels = textwrap.wrap(names, width=52) or ['']
            for i in range(max(len(texts), len(labels))):
                text_cell(labels[i] if i < len(labels) else '', texts[i] if i < len(texts) else '')
        x += 11
        if x > right:
            next_row(29)

    if x > left:
        next_row(38)
    text_cell('', '本曲和弦指法 · G C E A')
    next_row(36)
    shapes = chord_shapes()
    names = list(dict.fromkeys(chord['chord'] for chord in chords if chord['chord'] in shapes))
    for i, name in enumerate(names):
        if i % 7 == 0 and y < 125:
            next_row(52)
        pages[-1].append(('shape', left + i % 7 * (right - left) / 7, y, name, shapes[name]))
        if i % 7 == 6 and i + 1 < len(names):
            next_row(69)
    pages = [cells for cells in pages if cells]

    note = ' · 无逐字时间戳的行按句估算' if any(line['kind'] == 'lyric' and not line.get('words') for line in lyrics) else ''
    with PdfPages(target) as pdf:
        for page, cells in enumerate(pages, 1):
            fig = plt.figure(figsize=(8.27, 11.69), facecolor='white')
            ax = fig.add_axes((0, 0, 1, 1), xlim=(0, page_width), ylim=(0, page_height))
            ax.set_axis_off()
            ax.text(left, 785, title + ' · 歌词和弦谱', fontproperties=font, fontsize=19, color='#263b38')
            ax.text(left, 760, f'{key}  /  {bpm:g} BPM  /  G C E A{note}', fontproperties=font, fontsize=9, color='#61706d')
            ax.text(left, 744, '拨弦：G 拇指 p · C 食指 i · E 中指 m · A 无名指 a     ↓ 食指从 G 向 A 下扫',
                    fontproperties=font, fontsize=9, color='#61706d')
            for kind, px, py, first, last in cells:
                if kind == 'text':
                    ax.text(px, py, first, fontproperties=chord_font, color='#347760')
                    ax.text(px, py - 14, last, fontproperties=font, color='#263b38')
                elif kind == 'tab':
                    bar, strings = first, last
                    ax.text(px + 12, py + 6, str(bar['index']), fontsize=8, color='#61706d')
                    for i, string in enumerate(strings):
                        sy = py - i * 8
                        ax.text(px + 7, sy, string, fontsize=7, va='center', ha='right')
                        ax.plot([px + 11, px + bar_width - 3], [sy, sy], lw=.6, color='#61706d')
                    for beat in bar['beats']:
                        fraction = (beat['start'] - bar['start']) / max(bar['duration'], .001)
                        nx = px + 16 + fraction * (bar_width - 26)
                        for note in beat['notes']:
                            ax.text(nx, py - (note['string'] - 1) * 8, str(note['fret']),
                                    ha='center', va='center', fontsize=7,
                                    bbox={'facecolor': 'white', 'edgecolor': 'none', 'pad': .25})
                        if beat['notes']:
                            ax.text(nx, py - 36, '♪' if beat['value'] >= 8 else '♩',
                                    ha='center', fontsize=7, color='#61706d')
                else:
                    name, shape = first, last
                    ax.text(px + 14, py + 9, name, ha='center', fontsize=10, weight='bold')
                    base = min(fret for fret in shape if fret > 0) - 1 if max(shape) > 5 else 0
                    if base:
                        ax.text(px - 2, py - 6, str(base + 1), ha='right', fontsize=6)
                    for i in range(6):
                        ax.plot([px, px + 27], [py - i * 7] * 2, lw=.6, color='#61706d')
                    for i, fret in enumerate(shape):
                        sx = px + i * 9
                        ax.plot([sx, sx], [py, py - 35], lw=.6, color='#61706d')
                        if fret:
                            ax.scatter(sx, py - (fret - base - .5) * 7, s=12, color='#347760', zorder=3)
                        else:
                            ax.scatter(sx, py + 3, s=9, facecolors='none', edgecolors='#347760', linewidths=.6)
            ax.text(right, 30, f'{page}/{len(pages)}', ha='right', fontsize=9, color='#61706d')
            pdf.savefig(fig)
            plt.close(fig)

def save_json(path: Path, data) -> None:
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(path)
