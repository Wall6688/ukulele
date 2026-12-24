"""Match local synchronized lyrics exported by LDDC and other LRC editors."""
import os
import re
import unicodedata
from pathlib import Path

from .lyrics import parse_lrc


def _key(value: str) -> str:
    return ''.join(c for c in unicodedata.normalize('NFKC', value).casefold() if c.isalnum())


def _track(value: str) -> str:
    return _key(re.sub(r'^\s*\d{1,3}[.、_\s-]+', '', value))


def lookup(song: dict, duration: float, runtime: Path) -> list[dict]:
    root = Path(os.environ.get('XIANPU_LYRICS_DIR') or runtime / 'lyrics')
    title = _track(song['title'])
    artist = _key(song.get('artist', ''))
    if artist == '未知歌手':
        artist = ''
    if not title or not root.is_dir():
        return []
    pair = {artist + title, title + artist} if artist else set()
    filename = _track(Path(song.get('filename', '')).stem)
    results = []
    for path in root.rglob('*'):
        if path.suffix.lower() not in ('.lrc', '.elrc') or path.is_symlink():
            continue
        try:
            if not path.resolve().is_relative_to(root.resolve()) or not path.is_file() or path.stat().st_size > 400000:
                continue
            data = path.read_bytes()
            if data.startswith((b'\xff\xfe', b'\xfe\xff')):
                text = data.decode('utf-16')
            else:
                try:
                    text = data.decode('utf-8-sig')
                except UnicodeDecodeError:
                    text = data.decode('gb18030')
            tags = {k.lower(): v.strip() for k, v in re.findall(r'(?im)^\s*\[(ti|ar|length):([^\]\n]*)\]', text)}
            stem = _track(path.stem)
            tagged = _key(tags.get('ti', ''))
            singer = _key(tags.get('ar', ''))
            if tagged and tagged not in (title, filename) and title not in (singer + tagged, tagged + singer):
                continue
            if artist and singer and singer != artist:
                continue
            if not tagged and stem not in {title, filename, *pair}:
                continue
            length = re.fullmatch(r'(\d{1,3}):([0-5]\d(?:\.\d+)?)', tags.get('length', ''))
            if length and abs(int(length[1]) * 60 + float(length[2]) - duration) > 3:
                continue
            if len(text) > 100000:
                continue
            lines = parse_lrc(text, duration)
            if not lines:
                continue
            exact = bool(artist and (singer == artist and tagged == title or stem in pair))
            results.append({'name': path.name, 'text': text, 'exact': exact, 'count': len(lines),
                            'timed': sum(bool(line.get('words')) for line in lines)})
        except (ValueError, OSError):
            continue
    return sorted(results, key=lambda row: (not row['exact'], -row['timed'], row['name']))[:10]
