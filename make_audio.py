#!/usr/bin/env python3
"""
生成“合成音频样例”：四个可区分的正弦片段 + 三条按词序拼好的样例音频。

原始附件样本（已随 src/ 交付）是四个 8kHz/0.5s 正弦片段：
   clip-1 = 454Hz（“请稍候”）
   clip-2 = 579Hz（“随后到”）
   clip-3 = 704Hz（“门口取件”）
   clip-4 = 829Hz（B 整句重录，与 A 同名文字、不同音频版本）

本脚本按相同规格重新合成，并额外输出：
   assets/sample-A.wav   A 三段按确认词序拼合 → 454, 579, 704
   assets/sample-B.wav   B 整句重录 → 829
   assets/sample-misordered.wav  旧版错序 [0,2,1] → 454, 704, 579（对照组）

用法：
    python make_audio.py
"""
from pathlib import Path
import math
import struct
import wave

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / 'assets'
SR, DUR = 8000, 0.5           # 8kHz、0.5s，与附件一致
TONES = {1: 454, 2: 579, 3: 704, 4: 829}
AMPLITUDE = 3300              # 与附件峰值的量级一致


def tone(freq, seconds=DUR, sr=SR, amp=AMPLITUDE):
    n = int(sr * seconds)
    out = []
    for i in range(n):
        v = int(amp * math.sin(2 * math.pi * freq * i / sr))
        out.append(struct.pack('<h', max(-32768, min(32767, v))))
    return out


def write_wav(path, frames, sr=SR):
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(b''.join(frames))
    total = sum(len(f) for f in frames) // 2 / sr
    print(f'wrote {path}  ({total:.2f}s, {sum(len(f) for f in frames)} bytes)')


def main():
    for i, f in TONES.items():
        write_wav(ASSETS / 'samples' / f'clip-{i}.wav', tone(f))
    write_wav(ASSETS / 'sample-A.wav', tone(TONES[1]) + tone(TONES[2]) + tone(TONES[3]))
    write_wav(ASSETS / 'sample-B.wav', tone(TONES[4]))
    write_wav(ASSETS / 'sample-misordered.wav', tone(TONES[1]) + tone(TONES[3]) + tone(TONES[2]))


if __name__ == '__main__':
    main()
