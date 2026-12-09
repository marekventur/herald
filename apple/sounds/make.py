#!/usr/bin/env python3
"""Synthesises Herald's notification sounds (original, no samples) into apple/Herald/App/Sounds/*.caf.

Run from the repo root: python3 apple/sounds/make.py  (needs ffmpeg for the CAF container).
Notification sounds must be under 30 s and in the app bundle. The names here must match SOUNDS in
src/push/payload.ts and NotificationSound in apple/Herald/App/Views.swift.
"""
import math
import os
import struct
import subprocess
import tempfile
import wave

RATE = 44100
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "Herald", "App", "Sounds")


def tone(freq, dur, decay, partials=((1, 1.0),), attack=0.004):
    out = []
    for i in range(int(RATE * dur)):
        t = i / RATE
        env = min(1.0, t / attack) * math.exp(-t / decay)
        out.append(env * sum(a * math.sin(2 * math.pi * freq * m * t) for m, a in partials))
    return out


def mix(length, placed):
    buf = [0.0] * int(RATE * length)
    for start, samples in placed:
        s = int(RATE * start)
        for i, v in enumerate(samples):
            if s + i < len(buf):
                buf[s + i] += v
    peak = max(abs(v) for v in buf) or 1
    # A short fade-out so nothing ends with a click.
    fade = int(RATE * 0.02)
    for i in range(fade):
        buf[-1 - i] *= i / fade
    return [v / peak for v in buf]


SOFT = ((1, 1.0), (2, 0.25), (3, 0.08))
BRIGHT = ((1, 1.0), (2, 0.5), (3, 0.3), (4, 0.15))
BELL = ((1, 1.0), (2.0, 0.6), (2.76, 0.45), (5.4, 0.25), (8.93, 0.1))

# name: (length in seconds, gain, [(start, samples)])
SOUNDS = {
    # Two rising notes.
    "chime": (0.9, 0.8, [(0, tone(659.3, 0.6, 0.18, SOFT)), (0.14, tone(987.8, 0.7, 0.22, SOFT))]),
    # One short, bright note.
    "ping": (0.5, 0.8, [(0, tone(1760, 0.45, 0.09, SOFT))]),
    # A struck bell with inharmonic partials.
    "bell": (1.6, 0.75, [(0, tone(523.3, 1.6, 0.45, BELL))]),
    # Three quick beeps.
    "pulse": (0.6, 0.7, [(i * 0.15, tone(880, 0.09, 0.05, SOFT, attack=0.002)) for i in range(3)]),
    # Urgent: a rising arpeggio, played twice.
    "alert": (1.7, 0.95, [
        (r * 0.8 + k * 0.1, tone(f, 0.25, 0.12, BRIGHT, attack=0.002))
        for r in range(2) for k, f in enumerate((523.3, 659.3, 784.0, 1046.5))
    ]),
}

os.makedirs(OUT, exist_ok=True)
for name, (length, gain, placed) in SOUNDS.items():
    data = mix(length, placed)
    fd, wav = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    with wave.open(wav, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(v * gain * 32767)) for v in data))
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", wav, "-c:a", "pcm_s16le", "-f", "caf",
                    os.path.join(OUT, f"{name}.caf")], check=True)
    os.unlink(wav)
    print(name)
