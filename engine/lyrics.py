"""Detect timed lyrics from the imported recording, or parse a supplied LRC."""
import re
from bisect import bisect_right
from difflib import SequenceMatcher
from functools import lru_cache
from pathlib import Path

from .score import LYRICS_PDF, render_lyrics_pdf, save_json, singalong_ranges, singalong_score

LRC_TIME = r'(\d{1,3}):([0-5]\d(?:\.\d{1,3})?)'
TIMESTAMP = re.compile(r'\[' + LRC_TIME + r'\]')
WORD_TIMESTAMP = re.compile(r'<' + LRC_TIME + r'>')
LRC_OFFSET = re.compile(r'^\s*\[offset:\s*([+-]?\d{1,9})\s*\]\s*$', re.IGNORECASE | re.MULTILINE)
BREAK = re.compile(r'[，。！？；、,.!?;]$')


def _seconds(stamp: re.Match) -> float:
    return int(stamp[1]) * 60 + float(stamp[2])


def _lrc_line(body: str, start: float, shift: float, duration: float) -> dict:
    """Read angle-bracket word starts or square-bracket word ends."""
    prefix_timing = WORD_TIMESTAMP.search(body) is not None
    pattern = WORD_TIMESTAMP if prefix_timing else TIMESTAMP
    spans, words = [], []
    last, cursor, offset = 0, start, 0
    for stamp in pattern.finditer(body):
        chunk = body[last:stamp.start()]
        time = min(duration, max(cursor, round(_seconds(stamp) + shift, 3)))
        if chunk:
            spans.append(chunk)
            words.append({'offset': offset, 'limit': offset + len(chunk), 'start': cursor, 'end': time})
            offset += len(chunk)
        cursor, last = time, stamp.end()
    suffix = body[last:]
    if suffix:
        spans.append(suffix)
        if prefix_timing and last:
            # Without an end marker the final word still has a known onset.
            words.append({'offset': offset, 'limit': offset + len(suffix), 'start': cursor, 'end': cursor})

    raw = ''.join(spans)
    left, right = len(raw) - len(raw.lstrip()), len(raw.rstrip())
    line = {'start': start, 'text': raw.strip()}
    aligned = [{**word, 'offset': max(left, word['offset']) - left, 'limit': min(right, word['limit']) - left}
               for word in words if max(left, word['offset']) < min(right, word['limit'])]
    if aligned:
        line['words'] = aligned
        if last and not suffix.strip() and cursor > start:
            line['end'] = cursor
    return line


def parse_lrc(text: str, duration: float, *, preview=False) -> list[dict]:
    text = text.lstrip('\ufeff')
    offset = LRC_OFFSET.search(text)
    adjustment = -int(offset[1]) / 1000 if offset else 0
    lines, stops = {}, set()
    for line in text.splitlines():
        line = line.lstrip('\ufeff \t')
        head = TIMESTAMP.match(line)
        if head is None:
            continue
        stamps = [head]
        while stamp := TIMESTAMP.match(line, stamps[-1].end()):
            stamps.append(stamp)
        body = line[stamps[-1].end():]
        original_start = _seconds(head)
        for stamp in stamps:
            shift = _seconds(stamp) + adjustment
            start = round(max(0, shift), 3)
            if start > duration or (start == duration and body.strip()):
                continue
            if not body.strip():
                stops.add(start)
                continue
            entry = _lrc_line(body, start, shift - original_start, duration)
            if preview:
                def shifted(marker):
                    ms = round(min(duration, max(0, _seconds(marker) + shift - original_start)) * 1000)
                    return f'{marker[0][0]}{ms // 60000:02d}:{ms % 60000 / 1000:06.3f}{marker[0][-1]}'

                stamp_pattern = WORD_TIMESTAMP if WORD_TIMESTAMP.search(body) else TIMESTAMP
                entry['raw'] = stamp_pattern.sub(shifted, body).strip()
            if entry['text'] and (not lines.get(start, {}).get('words') or entry.get('words')):
                lines[start] = entry
    if text.strip() and not lines:
        raise ValueError('未找到有效时间戳，请使用 [00:12.50]歌词 的 LRC 格式')
    stops = sorted(stops)
    ordered = [lines[start] for start in sorted(lines)]
    for index, line in enumerate(ordered):
        stop = bisect_right(stops, line['start'])
        next_line = ordered[index + 1]['start'] if index + 1 < len(ordered) else duration
        if stop < len(stops) and stops[stop] <= next_line:
            line['end'] = min(stops[stop], line.get('end', duration))
    return ordered


def align_lyrics(current: list, candidate: list) -> list:
    """Align in playback order, keeping skipped phrases local to their time range."""
    n, m = len(current), len(candidate)
    if n * m > 2000000 or n + m > 3500:
        raise ValueError('时间轴过长，请分段校对')
    steps = [bytearray(m + 1) for _ in range(n + 1)]
    costs = list(range(m + 1))
    for i, left in enumerate(current, 1):
        row = [i]
        for j, right in enumerate(candidate, 1):
            gap = abs(left['start'] - right['start'])
            same = left['text'] == right['text']
            penalty = 3 if gap > (6 if same else 2.5) else gap * .25 + (0 if same else .75)
            options = (costs[j - 1] + penalty, costs[j] + 1, row[-1] + 1)
            best = min(options)
            steps[i][j] = options.index(best)
            row.append(best)
        costs = row
    pairs = []
    while n or m:
        step = 2 if not n else 1 if not m else steps[n][m]
        pairs.append((current[n - 1] if step != 2 else None, candidate[m - 1] if step != 1 else None))
        n -= step != 2
        m -= step != 1
    return pairs[::-1]


def parse_plain(text: str) -> list[dict]:
    """Read an untimed lyric body: one entry per non-empty line, no timestamps."""
    lines = []
    for raw in text.splitlines():
        body = raw.strip()
        if not body or TIMESTAMP.search(body):
            continue
        lines.append({'start': None, 'end': None, 'text': body, 'raw': body})
    return lines


def align_plain(current: list, candidate: list) -> list:
    """Align an untimed lyric body by text, borrowing the current line's timestamps.

    A plain body has no timeline, so matched lines inherit the time of the lyric
    line they correct; lines that only exist in the plain body stay untimed and
    need a time typed in by hand.
    """
    n, m = len(current), len(candidate)
    if n * m > 2000000 or n + m > 3500:
        raise ValueError('歌词过长，请分段校对')
    keys = [re.sub(r'[\W_]+', '', line['text']).casefold() for line in candidate]
    steps = [bytearray(m + 1) for _ in range(n + 1)]
    costs = list(range(m + 1))
    for i, left in enumerate(current, 1):
        left_key = re.sub(r'[\W_]+', '', left['text']).casefold()
        row = [i]
        for j, key in enumerate(keys, 1):
            if key and key == left_key:
                penalty = 0
            else:
                score = SequenceMatcher(None, left_key, key).ratio() if key and left_key else 0
                # Whisper output is often garbled, so accept a loose text match
                # instead of making the user pair the line by hand.
                penalty = 1.2 - score if score >= .35 else 2.5
            options = (costs[j - 1] + penalty, costs[j] + 1, row[-1] + 1)
            best = min(options)
            steps[i][j] = options.index(best)
            row.append(best)
        costs = row
    pairs = []
    while n or m:
        step = 2 if not n else 1 if not m else steps[n][m]
        pairs.append((current[n - 1] if step != 2 else None, candidate[m - 1] if step != 1 else None))
        n -= step != 2
        m -= step != 1
    aligned = []
    for left, right in reversed(pairs):
        if right is not None and left is not None:
            right = {**right, 'start': left['start'], 'end': left.get('end')}
        aligned.append((left, right))
    return aligned


def to_lrc(lines: list[dict]) -> str:
    return '\n'.join(f"[{round(line['start'] * 100) // 6000:02d}:{(round(line['start'] * 100) % 6000) / 100:05.2f}]{line['text']}"
                     for line in lines)


def ready(model_path: Path) -> bool:
    return (all((model_path / file).is_file() for file in ('model.bin', 'config.json', 'tokenizer.json'))
            and any((model_path / file).is_file() for file in ('vocabulary.txt', 'vocabulary.json')))


@lru_cache(maxsize=1)
def load_model(model_path: Path):
    from faster_whisper import WhisperModel

    return WhisperModel(str(model_path), device='cpu', compute_type='int8', cpu_threads=6, local_files_only=True)


def _chunks(segment, limit: int) -> list[list]:
    words = [word for word in (segment.words or []) if word.start is not None and word.end is not None and word.word.strip()]
    if not words:
        return []
    chunks, group = [], []
    for word in words:
        text = ''.join(entry.word for entry in group).strip()
        if group and (len(text) >= limit or word.start - group[-1].end >= .7 or (len(text) >= 5 and BREAK.search(text))):
            chunks.append(group)
            group = []
        group.append(word)
    if group:
        text = ''.join(word.word for word in group)
        if chunks and len(text.strip()) <= 2 and group[0].start - chunks[-1][-1].end < .3:
            chunks[-1].extend(group)
        else:
            chunks.append(group)
    return chunks


def recognize(vocals: Path, duration: float, model_path: Path) -> list[dict]:
    from opencc import OpenCC

    if not ready(model_path):
        raise RuntimeError('歌词模型尚未安装，请运行 setup.ps1')
    model = load_model(model_path)
    segments, info = model.transcribe(str(vocals), beam_size=4, temperature=0, task='transcribe',
                                      condition_on_previous_text=False, word_timestamps=True, no_speech_threshold=None,
                                      vad_filter=True, vad_parameters={'threshold': .27, 'min_speech_duration_ms': 220,
                                                                       'min_silence_duration_ms': 450, 'speech_pad_ms': 300})
    simplified = OpenCC('t2s') if info.language in ('zh', 'yue') else None
    limit = 18 if info.language in ('zh', 'yue', 'ja') else 55
    lines = []
    for segment in segments:
        if segment.avg_logprob < -1.15 or (segment.no_speech_prob > .97 and segment.avg_logprob < -.85):
            continue
        for words in _chunks(segment, limit) or [[]]:
            raw = ''.join(word.word for word in words) if words else segment.text
            text = raw.strip()
            if simplified:
                text = simplified.convert(text)
            start = words[0].start if words else segment.start
            end = words[-1].end if words else segment.end
            start, end = round(max(0, start), 2), round(min(duration, end), 2)
            if not any(char.isalnum() for char in text) or end <= start:
                continue
            if lines and start <= lines[-1]['start']:
                continue
            line = {'start': start, 'end': end, 'text': text}
            if words and len(text) == len(raw.strip()):
                offset = len(raw.lstrip()) - len(raw)
                timings = []
                for word in words:
                    begin = max(0, offset + len(word.word) - len(word.word.lstrip()))
                    offset += len(word.word)
                    stop = min(len(text), offset)
                    if stop > begin:
                        timings.append({'offset': begin, 'limit': stop, 'start': word.start, 'end': word.end})
                line['words'] = timings
            lines.append(line)
    return lines


def instrumental_sections(stems: Path, lines: list[dict], bpm: float, duration: float) -> list[dict]:
    """Keep audible accompaniment in gaps between timed vocal lines."""
    import numpy as np
    import soundfile as sf

    if not lines:
        return []
    step = .25

    def frame_power(name):
        audio, sample_rate = sf.read(stems / f'{name}.wav', dtype='float32', always_2d=True)
        size = round(sample_rate * step)
        count = len(audio) // size
        return np.mean(np.square(audio[:count * size].reshape(count, size, -1)), axis=(1, 2))

    vocal = frame_power('vocals')
    backing = frame_power('other') + frame_power('bass') + frame_power('drums')
    if not len(vocal):
        return []
    quiet = (vocal <= max(1e-7, np.percentile(vocal, 90) * .035)) & (vocal <= backing * .09)
    audible = backing >= max(1e-6, np.percentile(backing, 85) * .004)
    minimum = max(2.5, 4 * 60 / bpm)
    candidates = [(0, lines[0]['start'], 'intro')]
    candidates.extend((left['end'], right['start'], 'interlude')
                      for left, right in zip(lines, lines[1:]) if 'end' in left)
    if 'end' in lines[-1]:
        candidates.append((lines[-1]['end'], duration, 'outro'))
    result = []
    for start, end, kind in candidates:
        if end - start < minimum:
            continue
        begin, finish = max(0, int(start / step)), min(len(vocal), int(end / step + .9999))
        indexes = np.flatnonzero((quiet & audible)[begin:finish]) + begin
        if not len(indexes):
            continue
        # Brief drum breaks and vocal-stem bleed should not split one playable passage.
        runs = np.split(indexes, np.where(np.diff(indexes) > 4)[0] + 1)
        for group in runs:
            begin_time = max(start, group[0] * step)
            end_time = min(end, (group[-1] + 1) * step)
            if end_time - begin_time >= minimum and len(group) / (group[-1] - group[0] + 1) >= .75:
                result.append({'start': round(begin_time, 2), 'end': round(end_time, 2), 'kind': kind})
    return result


def write_aligned_pdf(directory: Path, song: dict, score: dict) -> Path:
    pdf = directory / LYRICS_PDF
    temporary = pdf.with_suffix('.tmp.pdf')
    timeline = singalong_score(score, song['duration'])
    if not timeline:
        raise FileNotFoundError('这首歌没有歌词和弦谱')
    render_lyrics_pdf(song['title'], song['bpm'], song['key'], timeline, score['chords'], temporary)
    temporary.replace(pdf)
    return pdf


def store(directory: Path, song: dict, score: dict, lines: list[dict], origin: str, text: str | None = None) -> None:
    """Update lyrics and their export together while the caller holds the edit lock."""
    timeline = singalong_ranges(lines, score.get('instrumentalSections', []), song['duration'])
    score['lyrics'] = lines
    if timeline:
        write_aligned_pdf(directory, song, score)
    else:
        (directory / LYRICS_PDF).unlink(missing_ok=True)
    score['singalong'] = timeline
    score['lyricsText'] = to_lrc(lines) if text is None else text
    score['lyricsOrigin'] = origin if lines else None
    save_json(directory / 'score.json', score)


if __name__ == '__main__':
    import json
    import sys

    print(json.dumps(recognize(Path(sys.argv[1]), float(sys.argv[2]), Path(sys.argv[3])), ensure_ascii=True))
