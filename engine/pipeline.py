"""End-to-end MP3 to three persistent, editable score variants."""
import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from .music import (analyze_harmony, chord_shapes, map_register, quantize_melody,
                    reduce_accompaniment, select_melody, transcribe, write_midi)
from .lyrics import instrumental_sections, ready as lyrics_model_ready, store as store_lyrics
from .lyric_library import lookup
from .score import read_tab, render_chord_pdf, render_preview, save_json, write_tab_midi

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = Path(os.environ.get('XIANPU_RUNTIME', Path(os.environ.get('LOCALAPPDATA', Path.home())) / 'XianPuStudio'))
_separation_venv = RUNTIME / 'separation-env' / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
SEPARATION_PY = Path(os.environ.get('XIANPU_SEPARATION_PYTHON') or
                     (_separation_venv if os.name == 'nt' or _separation_venv.is_file() else sys.executable))
LYRICS_MODEL = RUNTIME / 'models' / 'whisper-small'
DATA = RUNTIME / 'data'


def _run_ffmpeg(source: Path, output: Path, flags: list) -> None:
    import imageio_ffmpeg

    subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error', '-y',
                    '-i', str(source), *flags, str(output)], check=True, capture_output=True)


def extract_cover(source: Path, directory: Path) -> bool:
    try:
        _run_ffmpeg(source, directory / 'cover.jpg', ['-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=400:400:force_original_aspect_ratio=decrease'])
        return (directory / 'cover.jpg').is_file()
    except subprocess.CalledProcessError:
        return False


def _separate(source: Path, output: Path, progress) -> None:
    if not SEPARATION_PY.is_file():
        raise RuntimeError(f'找不到人声分离 Python：{SEPARATION_PY}')
    process = subprocess.Popen([str(SEPARATION_PY), '-u', str(ROOT / 'engine' / 'separate.py'),
                                str(source), str(output), str(RUNTIME / 'models')],
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                               text=True, errors='replace', encoding='utf-8')
    tail = []
    with process.stdout:
        for line in process.stdout:
            tail.append(line.strip())
            tail = tail[-8:]
            match = re.search(r'(\d+)%\|', line)
            if match:
                progress(12 + round(int(match[1]) * .43), 'AI 分离人声、鼓、贝斯与伴奏')
    if process.wait() != 0:
        raise RuntimeError('音轨分离失败：' + ' '.join(tail)[-500:])


def recognize_lyrics(vocals: Path, duration: float) -> list[dict]:
    if not lyrics_model_ready(LYRICS_MODEL):
        raise RuntimeError(f'歌词识别模型未安装：{LYRICS_MODEL}')
    result = subprocess.run([sys.executable, '-m', 'engine.lyrics', str(vocals), str(duration), str(LYRICS_MODEL)],
                            cwd=ROOT, capture_output=True, text=True, encoding='utf-8', errors='replace')
    if result.returncode != 0:
        print('Lyrics worker failed:', result.returncode, result.stderr[-1600:], flush=True)
        raise RuntimeError('本地歌词识别未完成，可以重试或导入 LRC')
    return json.loads(result.stdout)


def recognize_song_lyrics(directory: Path, duration: float, bpm: float, progress) -> tuple[list[dict], list[dict]]:
    if not lyrics_model_ready(LYRICS_MODEL):
        raise RuntimeError(f'歌词识别模型未安装：{LYRICS_MODEL}')
    with tempfile.TemporaryDirectory(prefix='xianpu-lyrics-') as temporary:
        working = Path(temporary)
        wave = working / 'mix.wav'
        progress(5, '读取原曲')
        _run_ffmpeg(directory / 'original.mp3', wave, ['-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le'])
        progress(12, '分离人声')
        _separate(wave, working, progress)
        progress(58, '识别歌词与时间戳')
        lines = recognize_lyrics(working / 'vocals.wav', duration)
        return lines, instrumental_sections(working, lines, bpm, duration)


def _arrange(midi: Path, difficulty: str, bpm: float, working: Path, directory: Path, name: str, log=None):
    output = working / f'{name}-arrangement'
    environment = dict(os.environ)
    environment['PYTHONPATH'] = str(ROOT / 'vendor') + os.pathsep + environment.get('PYTHONPATH', '')
    environment['PYTHONIOENCODING'] = 'utf-8'
    result = subprocess.run([sys.executable, '-m', 'uketab', 'arrange', str(midi), '--tempo', str(bpm),
                             '--output-dir', str(output), '--pdf', '--progress-json'], env=environment,
                            capture_output=True, text=True, encoding='utf-8', errors='replace')
    if log:
        log.write_text(result.stdout + '\n' + result.stderr, encoding='utf-8')
    file = output / f'{midi.stem}-{difficulty}.gp5'
    if not file.exists():
        raise RuntimeError(f'{name} 的指法校验未通过')
    for extension in ('gp5', 'pdf', 'txt'):
        shutil.copyfile(output / f'{midi.stem}-{difficulty}.{extension}', directory / f'{name}.{extension}')
    report = json.loads((output / f'{midi.stem}-report.json').read_text(encoding='utf-8'))
    shutil.copyfile(output / f'{midi.stem}-report.json', directory / f'{name}-report.json')
    return report['arrangements'][difficulty]


def run_pipeline(directory: Path, song: dict, progress) -> dict:
    started = time.perf_counter()
    source = directory / 'original.mp3'
    progress(5, '读取音频与封面')
    cover = extract_cover(source, directory)
    with tempfile.TemporaryDirectory(prefix='xianpu-') as temporary:
        working = Path(temporary)
        wave = working / 'mix.wav'
        _run_ffmpeg(source, wave, ['-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le'])
        progress(12, 'AI 分离人声、鼓、贝斯与伴奏')
        _separate(wave, working, progress)
        progress(57, '检测节拍、调性与和弦')
        bpm, detected_bpm, key, duration, chords = analyze_harmony(wave, working / 'other.wav', working / 'bass.wav', song.get('requestedBpm'))
        progress(67, '识别主旋律与伴奏音符')
        vocal_events = transcribe(working / 'vocals.wav')
        other_events = transcribe(working / 'other.wav')
        melody_source = '人声' if len(vocal_events) >= max(8, len(other_events) * .06) else '乐器'
        melody = select_melody(vocal_events if melody_source == '人声' else other_events)
        if not melody:
            raise RuntimeError('没有识别到可用的旋律，请尝试更清晰的音乐录音')
        progress(77, '量化节奏与优化尤克里里指法')
        easy = quantize_melody(melody, map_register(melody, 74), bpm, 2)
        advanced = quantize_melody(melody, map_register(melody, 84), bpm, 4)
        fingerstyle = reduce_accompaniment(advanced, other_events, bpm) if melody_source == '人声' else advanced
        easy_midi, hard_midi = working / 'melody.mid', working / 'fingerstyle.mid'
        write_midi(easy, bpm, easy_midi)
        write_midi(fingerstyle, bpm, hard_midi)
        easy_report = _arrange(easy_midi, 'easy', bpm, working, directory, 'melody', directory / 'melody-log.txt')
        progress(84, '校验指弹谱')
        try:
            finger_report = _arrange(hard_midi, 'hard', bpm, working, directory, 'fingerstyle', directory / 'fingerstyle-log.txt')
        except RuntimeError:
            # A smaller reduction of the detected notes still preserves the melody when the chords cannot be played.
            shutil.rmtree(working / 'fingerstyle-arrangement', ignore_errors=True)
            write_midi(advanced, bpm, hard_midi)
            finger_report = _arrange(hard_midi, 'hard', bpm, working, directory, 'fingerstyle', directory / 'fingerstyle-log.txt')
            finger_report['simplified'] = True
        progress(91, '渲染乐谱与示范音频')
        score = {'chords': chords, 'shapes': chord_shapes(), 'melody': read_tab(directory / 'melody.gp5'),
                 'fingerstyle': read_tab(directory / 'fingerstyle.gp5')}
        render_chord_pdf(song['title'], bpm, key, chords, directory / 'chords.pdf')
        for name in ('melody', 'fingerstyle'):
            render_preview(score[name], directory / f'{name}.mp3')
            write_tab_midi(score[name], directory / f'{name}.mid')
        save_json(directory / 'score.json', score)
        lyrics_status, lyrics_error = 'empty', None
        progress(96, '匹配本地歌词库')
        matches = [entry for entry in lookup(song, duration, RUNTIME) if entry['exact']]
        matched = matches[0] if len(matches) == 1 else None
        if matched or (melody_source == '人声' and lyrics_model_ready(LYRICS_MODEL)):
            try:
                if matched:
                    from .lyrics import parse_lrc
                    lines = parse_lrc(matched['text'], duration)
                else:
                    progress(97, '识别弹唱歌词与时间戳')
                    lines = recognize_lyrics(working / 'vocals.wav', duration)
                if lines:
                    score['instrumentalSections'] = instrumental_sections(working, lines, bpm, duration)
                    store_lyrics(directory, {**song, 'bpm': bpm, 'key': key, 'duration': duration}, score, lines,
                                 'library' if matched else 'automatic', matched['text'] if matched else None)
                    lyrics_status = 'ready'
            except (RuntimeError, ValueError, OSError) as error:
                lyrics_status, lyrics_error = 'failed', str(error)
    return {'bpm': bpm, 'detectedBpm': round(detected_bpm, 1), 'key': key, 'duration': duration,
            'cover': cover, 'melodySource': melody_source, 'engineSeconds': round(time.perf_counter() - started, 1),
            'melodyNotes': easy_report['notes'], 'fingerstyleNotes': finger_report['notes'],
            'lyricsStatus': lyrics_status, 'lyricsError': lyrics_error,
            'chordCount': len(chords), 'validated': True, 'status': 'ready', 'progress': 100, 'stage': '转谱完成'}


def import_sample(directory: Path, original: Path, results: Path, song: dict) -> None:
    """Import the user's previously validated recording into their local library."""
    shutil.copyfile(original, directory / 'original.mp3')
    mapping = {'melody.gp5': 'vocal-easy/vocal-easy-easy.gp5', 'melody.pdf': 'vocal-easy/vocal-easy-easy.pdf',
               'melody.mid': 'vocal-easy.mid', 'melody.mp3': 'melody-preview.mp3',
               'fingerstyle.gp5': 'fingerstyle/fingerstyle-hard.gp5', 'fingerstyle.pdf': 'fingerstyle/fingerstyle-hard.pdf',
               'fingerstyle.mid': 'fingerstyle.mid', 'fingerstyle.mp3': 'fingerstyle-preview.mp3',
               'chords.pdf': 'chords-ukulele.pdf'}
    for name, path in mapping.items():
        shutil.copyfile(results / path, directory / name)
    with (results / 'chords-separated.csv').open(encoding='utf-8-sig', newline='') as file:
        chords = [{'start': float(row['start_sec']), 'end': float(row['end_sec']), 'chord': row['chord']}
                  for row in csv.DictReader(file)]
    score = {'chords': chords, 'shapes': chord_shapes(), 'melody': read_tab(directory / 'melody.gp5'),
             'fingerstyle': read_tab(directory / 'fingerstyle.gp5')}
    save_json(directory / 'score.json', score)
    song.update({'status': 'ready', 'progress': 100, 'stage': '转谱完成', 'key': 'Am', 'bpm': 68,
                 'detectedBpm': 136, 'duration': 266.77, 'cover': extract_cover(directory / 'original.mp3', directory),
                 'validated': True, 'chordCount': len(chords), 'melodyNotes': score['melody']['notes'],
                 'fingerstyleNotes': score['fingerstyle']['notes'], 'melodySource': '人声', 'engineSeconds': 176.0})
