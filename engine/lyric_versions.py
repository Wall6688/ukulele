import json
import math
import re
import unicodedata
from difflib import SequenceMatcher
from urllib.parse import urlencode
from urllib.error import HTTPError
from urllib.request import Request, urlopen

CATALOGUE = 'https://lrclib.net/api/v2/search?'
LOOKUP = 'https://lrclib.net/api/get/'
HEADERS = {'User-Agent': 'XianPuStudio/1.0 (track matching)', 'Accept': 'application/json'}


def _fetch(url: str):
    request = Request(url, headers=HEADERS)
    with urlopen(request, timeout=4) as response:
        return json.loads(response.read(512000))


def _catalogue(params: dict) -> list:
    payload = _fetch(CATALOGUE + urlencode(params))
    if not isinstance(payload, list):
        raise ValueError('歌词目录响应异常')
    return payload


def _similarity(query: str, candidate: str) -> float:
    if not query or not candidate:
        return 0
    if query == candidate:
        return 1
    if query in candidate:
        return .9
    return SequenceMatcher(None, query, candidate[:150]).ratio()


def search_versions(song: dict) -> list[dict]:
    title = re.sub(r'^\s*\d{1,3}[.、_\s-]+', '', song['title']).strip() or song['title']
    artist = _key(song.get('artist', ''))
    if artist == '未知歌手':
        artist = ''
    # Search by title first so a misspelled artist cannot exclude a good recording.
    cleaned = re.sub(r'[(（【\[].*?[)）】\]]', ' ', title).strip() or title
    payload = _catalogue({'track_name': cleaned})
    if not payload and len(cleaned) >= 4:
        payload = _catalogue({'q': cleaned[:max(2, len(cleaned) // 2)]})
    if payload:
        # A fragment may only return a subset of recordings. Expand the closest title once.
        names = [item['trackName'] for item in payload if isinstance(item, dict) and isinstance(item.get('trackName'), str)]
        full = max(names, key=lambda name: _similarity(_key(cleaned), _key(name)), default='')
        if _key(cleaned) != _key(full) and _similarity(_key(cleaned), _key(full)) >= .65:
            try:
                payload += _catalogue({'track_name': full})
            except (OSError, ValueError, RuntimeError):
                pass  # The first response still contains usable candidates.
    versions = []
    seen = set()
    for row in payload:
        if not isinstance(row, dict):
            continue
        name, singer, seconds = row.get('trackName'), row.get('artistName'), row.get('duration')
        if not isinstance(name, str) or not isinstance(singer, str) or not isinstance(seconds, (int, float)):
            continue
        if not math.isfinite(seconds) or seconds <= 0:
            continue
        identity = (name, singer, str(row.get('albumName')), seconds)
        if identity in seen:
            continue
        seen.add(identity)
        delta = round(abs(seconds - song['duration']), 2)
        similarity = max(_similarity(_key(title), _key(name)), _similarity(_key(cleaned), _key(name)))
        if similarity < .5:
            continue
        singer_score = _similarity(artist, _key(singer))
        exact = _key(name) == _key(title) and (not artist or singer_score == 1)
        versions.append({'id': row.get('id'), 'title': name, 'artist': singer,
                         'album': re.sub(r'^Optional\("(.*)"\)$', r'\1', str(row.get('albumName') or '')),
                         'duration': seconds, 'delta': delta, 'matched': exact and delta <= 2,
                         'rank': similarity * 5 + singer_score * 2 + 2 / (1 + delta),
                         'sync': '逐词' if row.get('hasWordSync') else '逐行' if row.get('hasSyncedLyrics') else '无同步标记'})
    return sorted(versions, key=lambda item: (not item['matched'], -item['rank'], item['delta']))[:6]


def fetch_version(version_id: int) -> dict:
    """Read one catalogue entry's lyrics body: the catalogue itself has no lyrics text."""
    if not isinstance(version_id, int) or version_id <= 0:
        raise ValueError('版本编号无效')
    try:
        payload = _fetch(f'{LOOKUP}{version_id}')
    except HTTPError as error:
        if error.code == 404:
            raise LookupError('LRCLIB 上没有这个版本的歌词正文') from error
        raise
    except ValueError as error:
        raise ValueError('歌词正文响应异常') from error
    if not isinstance(payload, dict):
        raise ValueError('歌词正文响应异常')
    synced = payload.get('syncedLyrics')
    plain = payload.get('plainLyrics')
    if isinstance(synced, str) and synced.strip():
        text = synced.strip()
        sync = '逐词' if payload.get('hasWordSync') else '逐行'
        timed = True
    elif isinstance(plain, str) and plain.strip():
        # Some catalogue entries only carry a plain body; it is still useful as a
        # reference, aligned by text with the current lyrics' timestamps.
        text = plain.strip()
        sync = '纯文本'
        timed = False
    else:
        raise ValueError('这个版本没有歌词正文')
    return {
        'id': version_id,
        'title': str(payload.get('trackName') or ''),
        'artist': str(payload.get('artistName') or ''),
        'album': re.sub(r'^Optional\("(.*)"\)$', r'\1', str(payload.get('albumName') or '')),
        'duration': payload.get('duration'),
        'sync': sync,
        'timed': timed,
        'text': text,
    }


def _key(value: str) -> str:
    return ''.join(c for c in unicodedata.normalize('NFKC', value).casefold() if c.isalnum())
