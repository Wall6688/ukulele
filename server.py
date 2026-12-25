"""Local application server and persistent, serial audio-processing queue."""
import argparse
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from engine.pipeline import DATA, ROOT, import_sample, recognize_song_lyrics, run_pipeline
from engine.lyric_versions import fetch_version, search_versions
from engine.lyrics import align_lyrics, align_plain, parse_lrc, parse_plain, store as store_lyrics, write_aligned_pdf
from engine.music import chord_shapes
from engine.score import LYRICS_PDF, change_fret, read_tab, render_chord_pdf, render_preview, render_tab_pdf, save_json, singalong_score, write_tab_midi

WEB = ROOT / 'web'
DATA.mkdir(parents=True, exist_ok=True)
STATE_LOCK = threading.RLock()
ENGINE_LOCK = threading.Lock()
QUEUE = ThreadPoolExecutor(max_workers=1, thread_name_prefix='transcribe')
IDENTIFIER = re.compile(r'^[a-zA-Z0-9-]{1,70}$')
ASSETS = {'original.mp3', 'cover.jpg', 'melody.mp3', 'fingerstyle.mp3', 'chords.pdf', 'lyrics.pdf', 'melody.pdf',
          'fingerstyle.pdf', 'melody.gp5', 'fingerstyle.gp5', 'melody.mid', 'fingerstyle.mid'}


def song_directory(song_id: str) -> Path:
    if not IDENTIFIER.fullmatch(song_id):
        raise ValueError('无效的歌曲编号')
    return DATA / song_id


def get_song(song_id: str) -> dict:
    with STATE_LOCK:
        path = song_directory(song_id) / 'song.json'
        if not path.is_file():
            raise FileNotFoundError('找不到这首歌曲')
        return json.loads(path.read_text(encoding='utf-8'))


def update_song(song_id: str, **changes) -> dict:
    with STATE_LOCK:
        song = get_song(song_id)
        song.update(changes)
        save_json(song_directory(song_id) / 'song.json', song)
        return song


def list_songs() -> list[dict]:
    songs = []
    for path in DATA.glob('*/song.json'):
        try:
            songs.append(get_song(path.parent.name))
        except (OSError, ValueError):
            continue
    return sorted(songs, key=lambda song: song['createdAt'], reverse=True)


def score_for_display(song: dict, score: dict) -> dict:
    if not score.get('lyrics') or 'duration' not in song:
        return score
    return {**score, 'singalong': singalong_score(score, song['duration'])}


def lyrics_pdf(song_id: str) -> Path:
    directory = song_directory(song_id)
    target = directory / LYRICS_PDF
    if target.is_file():
        return target
    with ENGINE_LOCK:
        if target.is_file():
            return target
        song = get_song(song_id)
        if song['status'] != 'ready':
            raise FileNotFoundError('歌词和弦谱正在生成')
        score = json.loads((directory / 'score.json').read_text(encoding='utf-8'))
        return write_aligned_pdf(directory, song, score)


def process_song(song_id: str) -> None:
    try:
        song = update_song(song_id, status='processing', progress=1, stage='正在准备音频', error=None)
        with ENGINE_LOCK:
            result = run_pipeline(song_directory(song_id), song,
                                  lambda percent, stage: update_song(song_id, progress=percent, stage=stage))
        update_song(song_id, **result)
    except Exception as error:
        update_song(song_id, status='failed', stage='转谱失败', error=str(error))
        print('Transcription failed:', song_id, repr(error), flush=True)


def process_lyrics(song_id: str) -> None:
    directory = song_directory(song_id)
    try:
        song = update_song(song_id, lyricsStatus='processing', lyricsStage='正在准备音频', lyricsError=None)
        with ENGINE_LOCK:
            score = json.loads((directory / 'score.json').read_text(encoding='utf-8'))
            if score.get('lyrics'):
                update_song(song_id, lyricsStatus='ready')
                return
            def report(percent, stage):
                update_song(song_id, lyricsProgress=percent, lyricsStage=stage)
            lines, sections = recognize_song_lyrics(directory, song['duration'], song['bpm'], report)
            if lines:
                score['instrumentalSections'] = sections
                store_lyrics(directory, song, score, lines, 'automatic')
            update_song(song_id, lyricsStatus='ready' if lines else 'empty', lyricsProgress=100,
                        lyricsStage='歌词识别完成' if lines else '未识别到清晰歌词')
    except Exception as error:
        update_song(song_id, lyricsStatus='failed', lyricsError=str(error))
        print('Lyrics recognition failed:', song_id, repr(error), flush=True)


def seed_demo(original: Path, results: Path) -> None:
    song_id = 'deep-night-harbor'
    directory = song_directory(song_id)
    if (directory / 'song.json').is_file():
        return
    directory.mkdir(parents=True, exist_ok=True)
    song = {'id': song_id, 'title': '深夜港湾', 'artist': '海南小崇', 'filename': original.name,
            'createdAt': int(time.time()), 'favorite': False, 'practiceSeconds': 0}
    import_sample(directory, original, results, song)
    save_json(directory / 'song.json', song)


class Handler(BaseHTTPRequestHandler):
    server_version = 'XianPuStudio/1.0'

    def reply(self, value, status=200):
        data = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)

    def get_body(self):
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size <= 1024 * 1024:
            raise ValueError('请求内容无效')
        return json.loads(self.rfile.read(size))

    def serve_file(self, path: Path):
        if not path.is_file():
            raise FileNotFoundError('文件不存在')
        size = path.stat().st_size
        start, end = 0, max(0, size - 1)
        partial = False
        range_header = self.headers.get('Range')
        if range_header:
            match = re.fullmatch(r'bytes=(\d*)-(\d*)', range_header)
            if not match or (not match[1] and not match[2]):
                self.send_error(416)
                return
            if match[1]:
                start = int(match[1])
                end = min(end, int(match[2])) if match[2] else end
            else:
                start = max(0, size - int(match[2]))
            if start > end or start >= size:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.end_headers()
                return
            partial = True
        length = end - start + 1 if size else 0
        self.send_response(206 if partial else 200)
        mime = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(length))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Cache-Control', 'no-cache')
        if partial:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if self.command == 'HEAD':
            return
        try:
            with path.open('rb') as file:
                file.seek(start)
                while length:
                    chunk = file.read(min(65536, length))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    length -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            path = unquote(urlparse(self.path).path)
            parts = path.strip('/').split('/')
            if path == '/healthz':
                return self.reply({'status': 'ok'})
            if path == '/api/songs':
                return self.reply(list_songs())
            if path == '/api/chords':
                return self.reply(chord_shapes())
            if len(parts) >= 3 and parts[:2] == ['api', 'songs']:
                song = get_song(parts[2])
                if len(parts) == 4 and parts[3] == 'lyrics-versions':
                    params = parse_qs(urlparse(self.path).query, keep_blank_values=True)
                    title = params.get('title', [song['title']])[0].strip()
                    artist = params.get('artist', [song.get('artist', '')])[0].strip()
                    if not title or len(title) > 100 or len(artist) > 100:
                        raise ValueError('请填写歌名，歌名和歌手各不超过 100 字')
                    song = {**song, 'title': title, 'artist': artist}
                    if song.get('status') != 'ready':
                        raise ValueError('请等待转谱完成')
                    try:
                        versions = search_versions(song)
                    except (OSError, ValueError, RuntimeError):
                        return self.reply({'error': 'LRCLIB 暂时连不上，请稍后重试。'}, 503)
                    return self.reply(versions)
                if len(parts) == 5 and parts[3] == 'lyrics-versions':
                    if not parts[4].isdigit():
                        raise ValueError('版本编号无效')
                    try:
                        body = fetch_version(int(parts[4]))
                    except LookupError as error:
                        return self.reply({'error': str(error)}, 404)
                    except ValueError as error:
                        return self.reply({'error': str(error)}, 400)
                    except (OSError, RuntimeError):
                        return self.reply({'error': 'LRCLIB 暂时连不上，请稍后重试。'}, 503)
                    return self.reply(body)
                if len(parts) == 4 and parts[3] == 'score':
                    score = json.loads((song_directory(song['id']) / 'score.json').read_text(encoding='utf-8'))
                    return self.reply(score_for_display(song, score))
                if len(parts) != 3:
                    return self.reply({'error': '接口不存在'}, 404)
                return self.reply(song)
            if len(parts) == 3 and parts[0] == 'media' and parts[2] in ASSETS:
                if parts[2] == 'lyrics.pdf':
                    return self.serve_file(lyrics_pdf(parts[1]))
                path = song_directory(parts[1]) / parts[2]
                if path.name in ('melody.mp3', 'fingerstyle.mp3'):
                    return self.serve_file(render_preview(path.with_suffix('.mid')))
                return self.serve_file(path)
            static = (WEB / path.lstrip('/')).resolve() if path != '/' else WEB / 'index.html'
            if not static.is_relative_to(WEB.resolve()):
                raise FileNotFoundError('页面不存在')
            return self.serve_file(static)
        except FileNotFoundError as error:
            self.reply({'error': str(error)}, 404)
        except (ValueError, OSError) as error:
            self.reply({'error': str(error)}, 400)

    def do_POST(self):
        try:
            url = urlparse(self.path)
            parts = url.path.strip('/').split('/')
            if url.path == '/api/songs':
                return self.upload(parse_qs(url.query))
            if len(parts) == 4 and parts[:2] == ['api', 'songs']:
                song_id = parts[2]
                song = get_song(song_id)
                if parts[3] == 'retry':
                    if song['status'] != 'failed':
                        raise ValueError('当前歌曲不需要重试')
                    updated = update_song(song_id, status='queued', progress=0, stage='等待处理', error=None)
                    QUEUE.submit(process_song, song_id)
                    return self.reply(updated, 202)
                if parts[3] == 'edit':
                    if song['status'] != 'ready':
                        raise ValueError('等待转谱完成后再编辑')
                    return self.edit_score(song, self.get_body())
                if parts[3] == 'lyrics-diff':
                    fields = self.get_body()
                    for field in ('current', 'candidate'):
                        raw = fields.get(field, '')
                        if not isinstance(raw, str) or len(raw) > 100000:
                            raise ValueError('歌词文本过长')
                    current = parse_lrc(fields['current'], song['duration'], preview=True)
                    try:
                        candidate = parse_lrc(fields['candidate'], song['duration'], preview=True)
                    except ValueError:
                        candidate = []
                    if candidate:
                        return self.reply(align_lyrics(current, candidate))
                    # 目录里有些版本只有纯文本正文，按文本对齐并沿用当前歌词的时间。
                    plain = parse_plain(fields['candidate'])
                    if not plain:
                        raise ValueError('请先提供带时间戳或纯文本的候选歌词')
                    return self.reply(align_plain(current, plain))
                if parts[3] == 'lyrics':
                    if song['status'] != 'ready':
                        raise ValueError('等待转谱完成后再添加歌词')
                    return self.save_lyrics(song, self.get_body())
                if parts[3] == 'recognize-lyrics':
                    if song['status'] != 'ready':
                        raise ValueError('等待转谱完成后再识别歌词')
                    with STATE_LOCK:
                        current = get_song(song_id)
                        if current.get('lyricsStatus') in ('queued', 'processing', 'ready'):
                            return self.reply(current, 202)
                        updated = update_song(song_id, lyricsStatus='queued', lyricsProgress=0, lyricsStage='等待歌词识别', lyricsError=None)
                        QUEUE.submit(process_lyrics, song_id)
                        return self.reply(updated, 202)
                if parts[3] == 'practice':
                    body = self.get_body()
                    seconds = max(0, min(3600, int(body.get('seconds', 0))))
                    with STATE_LOCK:
                        return self.reply(update_song(song_id, practiceSeconds=get_song(song_id).get('practiceSeconds', 0) + seconds))
            raise FileNotFoundError('接口不存在')
        except FileNotFoundError as error:
            self.reply({'error': str(error)}, 404)
        except (ValueError, KeyError, IndexError) as error:
            self.reply({'error': str(error)}, 400)
        except Exception as error:
            self.reply({'error': str(error)}, 500)

    def upload(self, query):
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size <= 100 * 1024 * 1024:
            raise ValueError('请选择 100 MB 以内的 MP3 文件')
        filename = query.get('filename', ['歌曲.mp3'])[0]
        if not filename.lower().endswith('.mp3'):
            raise ValueError('目前支持 MP3 格式')
        title = query.get('title', [Path(filename).stem])[0].strip() or Path(filename).stem
        artist = query.get('artist', ['未知歌手'])[0].strip() or '未知歌手'
        if len(title) > 100 or len(artist) > 100:
            raise ValueError('歌曲名或歌手名过长')
        bpm_text = query.get('bpm', [''])[0]
        bpm = float(bpm_text) if bpm_text else None
        if bpm is not None and not 30 <= bpm <= 280:
            raise ValueError('请输入 30–280 的 BPM')
        song_id = uuid.uuid4().hex
        directory = song_directory(song_id)
        directory.mkdir(parents=True)
        with (directory / 'original.mp3').open('wb') as file:
            remaining = size
            while remaining:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    raise ValueError('上传未完成，请重新选择歌曲')
                file.write(chunk)
                remaining -= len(chunk)
        song = {'id': song_id, 'filename': filename, 'title': title, 'artist': artist, 'requestedBpm': bpm,
                'createdAt': int(time.time()), 'favorite': False, 'practiceSeconds': 0, 'status': 'queued',
                'progress': 0, 'stage': '等待处理'}
        save_json(directory / 'song.json', song)
        QUEUE.submit(process_song, song_id)
        self.reply(song, 202)

    def edit_score(self, song, body):
        directory = song_directory(song['id'])
        variant = body.get('variant')
        with ENGINE_LOCK:
            score = json.loads((directory / 'score.json').read_text(encoding='utf-8'))
            if variant == 'chords':
                index, name = int(body['index']), body['chord']
                if not 0 <= index < len(score['chords']) or name not in score['shapes']:
                    raise ValueError('无效的和弦编辑')
                score['chords'][index]['chord'] = name
                render_chord_pdf(song['title'], song['bpm'], song['key'], score['chords'], directory / 'chords.pdf')
                if score.get('lyrics'):
                    write_aligned_pdf(directory, song, score)
            elif variant in ('melody', 'fingerstyle'):
                path = directory / f'{variant}.gp5'
                bar, beat, note = int(body['bar']), int(body['beat']), int(body['note'])
                if min(bar - 1, beat, note) < 0:
                    raise ValueError('无效的音符编号')
                change_fret(path, bar, beat, note, int(body['fret']), 5 if variant == 'melody' else 15)
                score[variant] = read_tab(path)
                render_tab_pdf(song['title'], score[variant], directory / f'{variant}.pdf')
                write_tab_midi(score[variant], directory / f'{variant}.mid')
            else:
                raise ValueError('未知谱式')
            save_json(directory / 'score.json', score)
        return self.reply(score_for_display(song, score))

    def save_lyrics(self, song, body):
        directory = song_directory(song['id'])
        text = body.get('text', '')
        if not isinstance(text, str) or len(text) > 100000:
            raise ValueError('歌词文本过长')
        lines = parse_lrc(text, song['duration'])
        with ENGINE_LOCK:
            score = json.loads((directory / 'score.json').read_text(encoding='utf-8'))
            # Keep recognized vocal end times when only the line text was corrected.
            previous_lines = {line['start']: line for line in score.get('lyrics', [])}
            for line in lines:
                previous = previous_lines.get(line['start'], {})
                if not line.get('words'):
                    if 'end' in previous:
                        line.setdefault('end', previous['end'])
                    if previous.get('text') == line['text'] and previous.get('words'):
                        line['words'] = previous['words']
            store_lyrics(directory, song, score, lines, 'manual', text)
            update_song(song['id'], lyricsStatus='ready' if lines else 'empty', lyricsError=None, lyricsStage=None)
        return self.reply(score_for_display(song, score))

    def do_PATCH(self):
        try:
            parts = urlparse(self.path).path.strip('/').split('/')
            if len(parts) != 3 or parts[:2] != ['api', 'songs']:
                raise FileNotFoundError('接口不存在')
            body = self.get_body()
            song = get_song(parts[2])
            fields = {key: value for key, value in body.items() if key in ('favorite', 'title', 'artist')}
            if 'favorite' in fields and not isinstance(fields['favorite'], bool):
                raise ValueError('收藏状态无效')
            for key in ('title', 'artist'):
                if key in fields and (not isinstance(fields[key], str) or not fields[key].strip() or len(fields[key]) > 100):
                    raise ValueError('歌曲名称或歌手名称无效')
            self.reply(update_song(song['id'], **fields))
        except (ValueError, FileNotFoundError) as error:
            self.reply({'error': str(error)}, 400)


def main():
    parser = argparse.ArgumentParser(description='弦谱工作室本地应用')
    parser.add_argument('--host', default=os.environ.get('XIANPU_HOST', '127.0.0.1'))
    parser.add_argument('--port', type=int, default=os.environ.get('XIANPU_PORT', '8765'))
    parser.add_argument('--seed-mp3', type=Path)
    parser.add_argument('--seed-results', type=Path)
    args = parser.parse_args()
    if args.seed_mp3 and args.seed_results:
        seed_demo(args.seed_mp3, args.seed_results)
    # Restore incomplete jobs if the application was closed while processing.
    for song in list_songs():
        if song['status'] in ('processing', 'queued'):
            update_song(song['id'], status='queued', progress=0, stage='等待重新处理')
            QUEUE.submit(process_song, song['id'])
        elif song.get('lyricsStatus') in ('queued', 'processing'):
            update_song(song['id'], lyricsStatus='queued', lyricsProgress=0, lyricsStage='等待重新识别歌词')
            QUEUE.submit(process_lyrics, song['id'])
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f'弦谱工作室 http://{args.host}:{args.port}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
