"""Install and verify the shared Demucs and Whisper model files."""
import argparse
import hashlib
import os
import tempfile
from http.client import HTTPException
from pathlib import Path
from urllib.request import Request, urlopen

DEMUCS_NAME = '955717e8-8726e21a.th'
WHISPER_REVISION = '536b0662742c02347bc0e980a01041f333bce120'
WHISPER_HASHES = {
    'config.json': 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828',
    'model.bin': '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671',
    'tokenizer.json': 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab',
    'vocabulary.txt': '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913',
}


def model_files():
    yield DEMUCS_NAME, '8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4', (
        f'https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/{DEMUCS_NAME}',
    )
    for name, digest in WHISPER_HASHES.items():
        suffix = f'Systran/faster-whisper-small/resolve/{WHISPER_REVISION}/{name}?download=true'
        yield f'whisper-small/{name}', digest, tuple(
            f'{origin}/{suffix}' for origin in ('https://huggingface.co', 'https://hf-mirror.com')
        )


def file_matches(path: Path, expected: str) -> bool:
    if not path.is_file():
        return False
    with path.open('rb') as file:
        return hashlib.file_digest(file, 'sha256').hexdigest() == expected


def download(path: Path, expected: str, urls: tuple[str, ...]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    errors = []
    for url in urls:
        fd, temporary = tempfile.mkstemp(prefix=path.name + '.', suffix='.part', dir=path.parent)
        temp_path = Path(temporary)
        try:
            print(f'正在下载 {path.parent.name}/{path.name}…', flush=True)
            request = Request(url, headers={'User-Agent': 'XianPuStudio model installer'})
            digest = hashlib.sha256()
            with os.fdopen(fd, 'wb') as file, urlopen(request, timeout=20) as response:
                while chunk := response.read(1024 * 1024):
                    file.write(chunk)
                    digest.update(chunk)
            if digest.hexdigest() != expected:
                raise ValueError('SHA-256 校验失败')
            temp_path.replace(path)
            return
        except (OSError, HTTPException, ValueError) as error:
            errors.append(str(error))
        finally:
            temp_path.unlink(missing_ok=True)
    raise RuntimeError(f'无法下载模型文件 {path.name}：' + '；'.join(errors))


def install(directory: Path, check: bool = False) -> None:
    missing = []
    for name, digest, urls in model_files():
        path = directory / name
        if file_matches(path, digest):
            continue
        if check:
            missing.append(name)
        else:
            download(path, digest, urls)
    if missing:
        raise RuntimeError('模型文件缺失或校验失败：' + '、'.join(missing))
    print(f'转谱模型已就绪：{directory}', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='安装并校验弦谱工作室模型')
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--check', action='store_true', help='只校验已有文件')
    arguments = parser.parse_args()
    install(arguments.directory, arguments.check)
