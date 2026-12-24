"""Audio analysis and instrument-aware reduction of the imported recording."""
import itertools
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np

PITCH_NAMES = 'C C# D Eb E F F# G Ab A Bb B'.split()
OPEN_STRINGS = (67, 60, 64, 69)


@dataclass(frozen=True)
class Event:
    onset: float
    duration: float
    pitch: int
    strength: float


def chord_tones(chord: str) -> tuple[int, int, int]:
    root = PITCH_NAMES.index(chord.removesuffix('m'))
    return root, (root + (3 if chord.endswith('m') else 4)) % 12, (root + 7) % 12


def chord_shapes() -> dict:
    preferred = {'C': (0, 0, 0, 3), 'D': (2, 2, 2, 0), 'Dm': (2, 2, 1, 0),
                 'E': (4, 4, 4, 2), 'Em': (0, 4, 3, 2), 'F': (2, 0, 1, 0),
                 'G': (0, 2, 3, 2), 'Am': (2, 0, 0, 0), 'A': (2, 1, 0, 0),
                 'B': (4, 3, 2, 2), 'Cm': (0, 3, 3, 3), 'Eb': (0, 3, 3, 1),
                 'Ab': (5, 3, 4, 3), 'Fm': (1, 0, 1, 3)}
    shapes = {}
    for root in PITCH_NAMES:
        for suffix in ('', 'm'):
            name = root + suffix
            tones = set(chord_tones(name))
            candidates = [shape for shape in itertools.product(range(7), repeat=4)
                          if {(pitch + fret) % 12 for pitch, fret in zip(OPEN_STRINGS, shape)} == tones
                          and max(shape) - min((n for n in shape if n), default=0) <= 4]
            shapes[name] = list(preferred.get(name) or min(candidates, key=lambda f: (
                max(f) * 2 + sum(f) * .3 + len(set(n for n in f if n)) * .5, f)))
    return shapes


def analyze_harmony(source: Path, other: Path, bass: Path, requested_bpm: float | None):
    import librosa

    y, sr = librosa.load(source, sr=22050)
    accompaniment, _ = librosa.load(other, sr=sr)
    bass_audio, _ = librosa.load(bass, sr=sr)
    tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
    detected = float(np.asarray(tempo).reshape(-1)[0])
    bpm = requested_bpm or (detected / 2 if detected > 120 else detected)
    bpm = round(bpm or 80, 1)
    hop, fft = 512, 4096
    spectrum = np.abs(librosa.stft(accompaniment + bass_audio, n_fft=fft, hop_length=hop))
    chroma = librosa.feature.chroma_stft(S=spectrum ** 2, sr=sr, n_fft=fft, hop_length=hop)
    bass_chroma = librosa.feature.chroma_stft(S=np.abs(librosa.stft(bass_audio, n_fft=fft, hop_length=hop)) ** 2,
                                             sr=sr, n_fft=fft, hop_length=hop)
    if len(beats) < 2:
        beats = np.arange(0, chroma.shape[1], max(1, round(60 / bpm * sr / hop)))
    frames = np.unique(np.r_[0, beats, chroma.shape[1]])
    frames = frames[frames <= chroma.shape[1]]
    labels = [root + suffix for suffix in ('', 'm') for root in PITCH_NAMES]
    weights = np.zeros((24, 12))
    for i, label in enumerate(labels):
        root, third, fifth = chord_tones(label)
        weights[i, [root, third, fifth]] = (1, .82, .9)
    weights /= np.linalg.norm(weights, axis=1, keepdims=True)
    observations = []
    for a, b in zip(frames[:-1], frames[1:]):
        c = np.mean(chroma[:, a:b], axis=1)
        low = np.mean(bass_chroma[:, a:b], axis=1)
        c /= max(np.linalg.norm(c), 1e-7)
        low /= max(np.linalg.norm(low), 1e-7)
        observations.append(weights @ c + .35 * np.tile(low, 2))
    obs = np.asarray(observations)
    transition = np.full((24, 24), -.18)
    np.fill_diagonal(transition, 0)
    score, back = obs[0], []
    for observation in obs[1:]:
        candidate = score[:, None] + transition
        back.append(candidate.argmax(axis=0))
        score = candidate.max(axis=0) + observation
    path = [int(score.argmax())]
    for pointer in back[::-1]:
        path.append(int(pointer[path[-1]]))
    path.reverse()
    duration = len(y) / sr
    chords = []
    for i, (a, b) in enumerate(zip(frames[:-1], frames[1:])):
        start, end = float(a * hop / sr), min(float(b * hop / sr), duration)
        if end <= start:
            continue
        name = labels[path[i]]
        if chords and chords[-1]['chord'] == name:
            chords[-1]['end'] = round(end, 3)
        else:
            chords.append({'start': round(start, 3), 'end': round(end, 3), 'chord': name})
    # Krumhansl profiles estimate the overall key from the harmonic material.
    major = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
    minor = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
    mean_chroma = chroma.mean(axis=1)
    key_candidates = [(float(np.corrcoef(mean_chroma, np.roll(profile, root))[0, 1]),
                       PITCH_NAMES[root] + ('m' if mode == 'minor' else ''))
                      for mode, profile in [('major', major), ('minor', minor)] for root in range(12)]
    key = max(key_candidates)[1] if np.std(mean_chroma) > 1e-8 else 'C'
    return bpm, detected, key, duration, chords


def transcribe(path: Path) -> list[Event]:
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import predict

    model = Path(ICASSP_2022_MODEL_PATH)
    if model.suffix != '.onnx':
        model = Path(str(model) + '.onnx')
    _, _, events = predict(str(path), str(model), onset_threshold=.5)
    return [Event(float(start), float(end - start), int(pitch), float(strength))
            for start, end, pitch, strength, *_ in events if end - start >= .08]


def select_melody(events: list[Event]) -> list[Event]:
    groups = []
    for event in sorted((event for event in events if 38 <= event.pitch <= 85), key=lambda event: event.onset):
        if not groups or event.onset - groups[-1][0].onset > .04:
            groups.append([event])
        else:
            groups[-1].append(event)
    selected = []
    for group in groups:
        if not selected or group[0].onset - selected[-1].onset > 1.5:
            candidate = max(group, key=lambda event: (event.duration, event.strength))
        else:
            previous = selected[-1]
            candidate = min(group, key=lambda event: (abs(event.pitch - previous.pitch)
                            + 6 * (abs(event.pitch - previous.pitch) > 7) - .2 * min(event.duration, 1),
                            -event.duration, -event.strength))
        selected.append(candidate)
    return selected


def map_register(events: list[Event], highest: int) -> list[int]:
    choices = [[pitch for pitch in range(60, highest + 1) if (pitch - event.pitch) % 12 == 0]
               for event in events]
    costs = np.array([abs(pitch - 68) * .08 + abs(pitch - events[0].pitch - 12) * .035 for pitch in choices[0]])
    parents = []
    for i in range(1, len(events)):
        left, right = events[i - 1], events[i]
        if right.onset - left.onset > 1.5:
            values = np.array([[cost + abs(p - 68) * .08 for p in choices[i]] for cost in costs])
        else:
            values = np.array([[cost + abs((p - q) - (right.pitch - left.pitch)) * .7
                                + max(0, abs(p - q) - 7) * .25 + abs(p - 68) * .06 for p in choices[i]]
                               for q, cost in zip(choices[i - 1], costs)])
        parents.append(values.argmin(axis=0))
        costs = values.min(axis=0)
    index = int(costs.argmin())
    pitches = [choices[-1][index]]
    for i, pointer in reversed(list(enumerate(parents))):
        index = int(pointer[index])
        pitches.append(choices[i][index])
    return pitches[::-1]


def quantize_melody(events: list[Event], pitches: list[int], bpm: float, subdivision: int) -> list[Event]:
    step = 60 / bpm / subdivision
    slots = {}
    for event, pitch in zip(events, pitches):
        index = round(event.onset / step)
        if index not in slots or event.duration * event.strength > slots[index][0].duration * slots[index][0].strength:
            slots[index] = (event, pitch)
    events = []
    indexes = sorted(slots)
    for i, index in enumerate(indexes):
        event, pitch = slots[index]
        duration = max(1, round(event.duration / step)) * step
        if i + 1 < len(indexes):
            duration = min(duration, (indexes[i + 1] - index) * step)
        events.append(Event(index * step, duration, pitch, event.strength))
    return events


def reduce_accompaniment(melody: list[Event], accompaniment: list[Event], bpm: float) -> list[Event]:
    """Keep actual accompaniment notes at strong vocal onsets and during vocal gaps."""
    grid = 60 / bpm / 4
    by_slot = {}
    for event in accompaniment:
        if event.duration < .12 or event.strength < .18:
            continue
        slot = round(event.onset / grid)
        by_slot.setdefault(slot, []).append(event)
    result = list(melody)
    melody_slots = {round(event.onset / grid): event for event in melody}
    for slot, event in melody_slots.items():
        if slot % 4:
            continue
        candidates = []
        for note in by_slot.get(slot, []) + by_slot.get(slot - 1, []) + by_slot.get(slot + 1, []):
            for pitch in range(60, min(event.pitch, 73)):
                if pitch % 12 != note.pitch % 12:
                    continue
                valid = any(a != b and 0 <= pitch - sa <= 15 and 0 <= event.pitch - sb <= 15
                            for a, sa in enumerate(OPEN_STRINGS) for b, sb in enumerate(OPEN_STRINGS))
                if valid:
                    candidates.append((note.strength - abs(pitch - 64) * .025, pitch, note))
        if candidates:
            _, pitch, note = max(candidates, key=lambda value: value[0])
            result.append(Event(event.onset, min(event.duration, grid * 2, max(grid, note.duration)), pitch, note.strength))
    # Use one detected accompaniment note at each eighth-note slot, only where no vocal note sounds.
    for slot, notes in sorted(by_slot.items()):
        if slot % 2:
            continue
        onset = slot * grid
        if any(event.onset < onset + grid * 2 - .02 and event.onset + event.duration > onset for event in melody):
            continue
        note = max(notes, key=lambda event: event.strength * min(event.duration, .8))
        pitch = min((p for p in range(60, 75) if p % 12 == note.pitch % 12), key=lambda p: abs(p - 66))
        result.append(Event(onset, min(grid * 2, max(grid, note.duration)), pitch, note.strength))
    return sorted(result, key=lambda event: (event.onset, -event.pitch))


def write_midi(events: list[Event], bpm: float, path: Path) -> None:
    import pretty_midi

    midi = pretty_midi.PrettyMIDI(initial_tempo=bpm)
    instrument = pretty_midi.Instrument(24)
    for event in events:
        instrument.notes.append(pretty_midi.Note(velocity=max(35, min(95, round(event.strength * 75))),
                                                pitch=event.pitch, start=event.onset,
                                                end=event.onset + max(.04, event.duration)))
    midi.instruments.append(instrument)
    midi.write(str(path))
