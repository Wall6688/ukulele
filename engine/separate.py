"""Run the pinned Demucs model in its dedicated CPU runtime."""
import sys
from pathlib import Path

import soundfile as sf
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model


def main(source: Path, output: Path, models: Path) -> None:
    torch.set_num_threads(min(6, torch.get_num_threads()))
    model = get_model('955717e8', repo=models)
    audio, sample_rate = sf.read(source, dtype='float32', always_2d=True)
    if sample_rate != model.samplerate or audio.shape[1] != 2:
        raise ValueError('Demucs requires 44.1 kHz stereo input')
    mixture = torch.from_numpy(audio.T.copy())
    reference = mixture.mean(0)
    mean, deviation = reference.mean(), reference.std()
    if deviation < 1e-6:
        raise ValueError('音频中没有足够的声音可供分析')
    with torch.inference_mode():
        stems = apply_model(model, ((mixture - mean) / deviation)[None], device='cpu',
                            shifts=0, split=True, overlap=.25, progress=True,
                            num_workers=0)[0] * deviation + mean
    for name, stem in zip(model.sources, stems):
        sf.write(output / f'{name}.wav', stem.numpy().T, sample_rate, subtype='PCM_16')


if __name__ == '__main__':
    main(*map(Path, sys.argv[1:4]))
