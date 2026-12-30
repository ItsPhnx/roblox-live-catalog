# language: Python 3.11 (numpy/scipy/soundfile/zstandard), file: live_catalog/v4a_encode.py
# Encodes one 48 kHz stereo s16 WAV clip (typically 10 s) into a binary `V4A1` .v4a packet that
# V4StreamAudio.luau decodes (13-bit Zstd delta-PCM baseband + 9-band 60 Hz stereo SBR).
# Uses modal_streamer/v4_encoder.py (matched pair with modal_streamer/roblox_luau/V4StreamAudio.luau).
#
# Modes:
#   python v4a_encode.py <in.wav> <out.v4a>
#   python v4a_encode.py --worker            # stdin: <wav>\t<out>, stdout: one JSON line per clip

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODAL_DIR = os.environ.get("MODAL_STREAMER_DIR") or os.path.dirname(os.path.abspath(__file__))
if MODAL_DIR not in sys.path:
    sys.path.insert(0, MODAL_DIR)

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
from v4_encoder import SR, encode_pcm48k_to_v4a  # noqa: E402

TARGET_SAMPLES = 10 * SR  # 480000 @ 48 kHz


def encode_one(wav_path, out_path):
    x, sr = sf.read(wav_path, dtype="float32", always_2d=True)
    if sr != SR:
        raise ValueError(f"expected 48 kHz wav, got {sr}")
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    elif x.shape[1] > 2:
        x = x[:, :2]
    # pad/trim to the exact 10 s chunk grid so multi-hour playback never drifts
    n = len(x)
    if n < TARGET_SAMPLES:
        x = np.vstack((x, np.zeros((TARGET_SAMPLES - n, 2), dtype=np.float32)))
    elif n > TARGET_SAMPLES:
        x = x[:TARGET_SAMPLES]
    packet, stats = encode_pcm48k_to_v4a(x, zstd_level=9)
    tmp = out_path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(packet)
    os.replace(tmp, out_path)
    return {
        "ok": True,
        "bytes": len(packet),
        "samples": stats["n_dac_samples"],
        "sbr_frames": stats["n_sbr_frames"],
        "dur": stats["dur_sec"],
        "kbps": stats["kbps"],
        "snr_db": stats["snr_db"],
    }


def worker_loop():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        if line == "quit":
            break
        parts = line.split("\t")
        try:
            wav_path, out_path = parts[0], parts[1]
            res = encode_one(wav_path, out_path)
            res["wav"] = os.path.basename(wav_path)
        except Exception as e:  # report per-clip failure, keep worker alive
            res = {"ok": False, "wav": os.path.basename(parts[0]) if parts else "", "error": str(e)}
        sys.stdout.write(json.dumps(res) + "\n")
        sys.stdout.flush()


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--worker":
        worker_loop()
        return
    if len(sys.argv) < 3:
        print("usage: v4a_encode.py <in.wav> <out.v4a>", file=sys.stderr)
        sys.exit(2)
    print(json.dumps(encode_one(sys.argv[1], sys.argv[2])))


if __name__ == "__main__":
    main()
