"""
Universal V4 Pro Live Audio Encoder (.v4a binary format)
========================================================
Encodes a 48 kHz stereo PCM audio chunk (e.g. 10.0s) into a single compact
Zstd-compressed binary `.v4a` packet (~10-14 KB/s) playable on ALL Roblox live
clients with ZERO Roblox per-movie audio asset uploads:

  * Baseband: Energy-preserving stereo-to-mono downmix -> 12,000 Hz 13-bit
    Linear Delta-PCM (53-62 dB SNR, dead-silent noise floor between words).
    - Desktop (12k mode, 392/400 voices) plays the 12.0 kHz baseband directly
      (0 .. 5,460 Hz) + SBR bands 1..8 (5,460 .. 16,500 Hz).
    - Mobile / Voice-Chat-Safe (9k6 mode, 322/400 voices) anti-alias-decimates
      12.0 kHz -> 9.6 kHz once on chunk arrival (0 .. 4,368 Hz) + uses SBR
      band 0 (4,368 .. 5,460 Hz) and bands 1..7 so there is ZERO spectral gap!

Binary `.v4a` Layout (Little-Endian, 28-byte header):
  Offset  Type   Field
  0       4s     magic           = b"V4A1"
  4       u8     version         = 1
  5       u8     n_sbr_total     = 9   (band 0 = 4368..5460 Hz bridge; bands 1..8 = 5460..16500 Hz)
  6       u16    hop_48k         = 800 (60 Hz SBR frame rate)
  8       u32    fs_dac          = 12000
  12      u32    n_dac_samples   = e.g. 120000 for 10.0s
  16      u32    n_sbr_frames    = e.g. 600 for 10.0s
  20      u32    delta_zstd_len  = byte length of Zstd frame 1 (<i2 delta13 samples)
  24      u32    sbr_zstd_len    = byte length of Zstd frame 2 (u8 [frame, band, L/R])
  28      ...    delta_zstd_bytes (with Zstd uncompressed content size in header)
  28+D    ...    sbr_zstd_bytes   (with Zstd uncompressed content size in header)
"""

from __future__ import annotations

import struct
import numpy as np
from scipy import signal
import zstandard as zstd

SR = 48000
STEP_48K = 4          # 48000 / 4 = 12000 Hz universal baseband
FS_DAC = SR // STEP_48K
HOP_48K = 800         # 60 Hz SBR update rate
WIN_SBR = 384         # 8.0 ms crisp Hann window
NFFT_SBR = 1024
N_SBR_MAIN = 8        # 8 main bands: 5460 .. 16500 Hz
N_SBR_TOTAL = 9       # Band 0 (4368..5460 Hz bridge for 9.6 kHz mode) + 8 main bands

FC_9K6 = 9600 * 0.455   # 4368.0 Hz
FC_12K = 12000 * 0.455  # 5460.0 Hz
FC_TOP = 16500.0

# Edges: [4368.0, 5460.0, ... 8 geomspace steps to 16500.0]
MAIN_EDGES = np.geomspace(FC_12K, FC_TOP, N_SBR_MAIN + 1)
ALL_BAND_EDGES = np.concatenate(([FC_9K6], MAIN_EDGES))

HEADER_FMT = "<4sBBHIIIII"
HEADER_SIZE = struct.calcsize(HEADER_FMT)  # 28 bytes


def energy_preserving_mono_downmix(x_stereo: np.ndarray) -> np.ndarray:
    """Downmix stereo to mono while preserving wide-panned stereo energy (200-5500 Hz)."""
    if x_stereo.ndim == 1:
        return x_stereo.astype(np.float64)
    if x_stereo.shape[1] == 1:
        return x_stereo[:, 0].astype(np.float64)

    xL = x_stereo[:, 0].astype(np.float64)
    xR = x_stereo[:, 1].astype(np.float64)
    if len(xL) < 1024:
        return 0.5 * (xL + xR)

    nper = 1024
    nover = 768
    _, _, ZL = signal.stft(xL, fs=SR, nperseg=nper, noverlap=nover, window="hann")
    _, _, ZR = signal.stft(xR, fs=SR, nperseg=nper, noverlap=nover, window="hann")
    ZM = 0.5 * (ZL + ZR)
    mag_M = np.abs(ZM)
    mag_rms = np.sqrt(0.5 * (np.abs(ZL) ** 2 + np.abs(ZR) ** 2))

    boost = np.where(mag_M > 1e-8, np.clip(mag_rms / (mag_M + 1e-12), 1.0, 1.50), 1.0)
    freqs = np.fft.rfftfreq(nper, 1.0 / SR)
    w_f = np.where(freqs <= 5500.0, 1.0, np.exp(-(freqs - 5500.0) / 1000.0))
    eff_boost = 1.0 + (boost - 1.0) * w_f[:, None]
    _, xm = signal.istft(ZM * eff_boost, fs=SR, nperseg=nper, noverlap=nover, window="hann")
    return xm[: len(xL)]


def encode_pcm48k_to_v4a(pcm_stereo_f32: np.ndarray, zstd_level: int = 9) -> tuple[bytes, dict]:
    """Encode 48 kHz float32 stereo array (shape [N, 2], range -1..1) into `.v4a` bytes."""
    if pcm_stereo_f32.ndim == 1:
        pcm_stereo_f32 = np.column_stack((pcm_stereo_f32, pcm_stereo_f32))
    elif pcm_stereo_f32.shape[1] == 1:
        pcm_stereo_f32 = np.repeat(pcm_stereo_f32, 2, axis=1)

    n_in = len(pcm_stereo_f32)
    if n_in == 0:
        empty_cctx = zstd.ZstdCompressor(level=zstd_level, write_content_size=True)
        d_z = empty_cctx.compress(b"\x00\x00")
        s_z = empty_cctx.compress(bytes(N_SBR_TOTAL * 2))
        hdr = struct.pack(HEADER_FMT, b"V4A1", 1, N_SBR_TOTAL, HOP_48K, FS_DAC, 1, 1, len(d_z), len(s_z))
        return hdr + d_z + s_z, {"dur_sec": 0.0, "kbps": 0.0, "snr_db": 0.0}

    xL = pcm_stereo_f32[:, 0].astype(np.float64)
    xR = pcm_stereo_f32[:, 1].astype(np.float64)

    # Gentle peak safety ceiling (do NOT aggressively boost quiet dialogue/silence!)
    raw_peak = max(float(np.max(np.abs(xL))), float(np.max(np.abs(xR))), 1e-9)
    safety_gain = min(1.0, 0.94 / raw_peak)

    # 1. Baseband 12,000 Hz 13-bit Linear Delta-PCM
    xm = energy_preserving_mono_downmix(pcm_stereo_f32) * safety_gain
    x_dac = signal.resample_poly(xm, 1, STEP_48K)
    dac_peak = float(np.max(np.abs(x_dac))) + 1e-9
    if dac_peak > 0.96:
        x_dac = x_dac * (0.96 / dac_peak)

    q13 = np.clip(np.round(x_dac * 4095.0), -4096, 4095).astype(np.int16)
    sig_pow = float(np.mean(x_dac ** 2))
    err_pow = float(np.mean((x_dac - q13 / 4095.0) ** 2)) + 1e-12
    snr_db = 10.0 * np.log10(max(sig_pow, 1e-12) / err_pow)

    dq13 = np.diff(q13, prepend=0).astype("<i2")
    delta_bytes = dq13.tobytes()

    # 2. Vectorized 9-Band Stereo SBR (60 Hz frames, 8.0 ms Hann window)
    win_sbr = signal.windows.hann(WIN_SBR)
    w_e = float(np.sum(win_sbr ** 2))
    norm_factor = 2.0 / (NFFT_SBR * w_e + 1e-12)
    freqs = np.fft.rfftfreq(NFFT_SBR, 1.0 / SR)

    n_frames = int(np.ceil(n_in / HOP_48K))
    pad = WIN_SBR // 2
    needed_len = (n_frames - 1) * HOP_48K + WIN_SBR
    pad_right = max(WIN_SBR, needed_len - n_in - pad + 16)

    xL_p = np.pad(xL * safety_gain, (pad, pad_right))
    xR_p = np.pad(xR * safety_gain, (pad, pad_right))

    # Build strided [n_frames, WIN_SBR] frame matrices -> 1 batch rfft instead of Python loop!
    frame_starts = np.arange(n_frames) * HOP_48K
    idx_mat = frame_starts[:, None] + np.arange(WIN_SBR)[None, :]
    segs_L = xL_p[idx_mat] * win_sbr[None, :]
    segs_R = xR_p[idx_mat] * win_sbr[None, :]

    pL = (np.abs(np.fft.rfft(segs_L, n=NFFT_SBR, axis=1)) ** 2) * norm_factor
    pR = (np.abs(np.fft.rfft(segs_R, n=NFFT_SBR, axis=1)) ** 2) * norm_factor

    sbr_q = np.zeros((n_frames, N_SBR_TOTAL, 2), dtype=np.uint8)
    for bi in range(N_SBR_TOTAL):
        mask = (freqs >= ALL_BAND_EDGES[bi]) & (freqs < ALL_BAND_EDGES[bi + 1])
        rL = np.sqrt(np.maximum(0.0, np.sum(pL[:, mask], axis=1)))
        rR = np.sqrt(np.maximum(0.0, np.sum(pR[:, mask], axis=1)))
        for ci, r_arr in enumerate((rL, rR)):
            active = r_arr > 2.5e-4
            if np.any(active):
                db = np.clip(20.0 * np.log10(np.maximum(r_arr[active], 1e-9)), -72.0, 0.0)
                q_vals = np.clip(np.round((db + 72.0) / 72.0 * 254.0).astype(np.int32) + 1, 1, 255)
                sbr_q[active, bi, ci] = q_vals.astype(np.uint8)

    sbr_bytes = sbr_q.tobytes()

    # write_content_size=True is mandatory for Roblox EncodingService:DecompressBuffer!
    cctx = zstd.ZstdCompressor(level=zstd_level, write_content_size=True)
    delta_zstd = cctx.compress(delta_bytes)
    sbr_zstd = cctx.compress(sbr_bytes)

    header = struct.pack(
        HEADER_FMT,
        b"V4A1",
        1,
        N_SBR_TOTAL,
        HOP_48K,
        FS_DAC,
        len(q13),
        n_frames,
        len(delta_zstd),
        len(sbr_zstd),
    )
    packet = header + delta_zstd + sbr_zstd
    dur_sec = n_in / SR
    stats = {
        "dur_sec": round(dur_sec, 3),
        "n_dac_samples": int(len(q13)),
        "n_sbr_frames": int(n_frames),
        "packet_bytes": len(packet),
        "delta_zstd_bytes": len(delta_zstd),
        "sbr_zstd_bytes": len(sbr_zstd),
        "kbps": round((len(packet) / max(dur_sec, 1e-6)) / 1024.0, 2),
        "snr_db": round(float(snr_db), 1),
    }
    return packet, stats


def decode_raw_s16le_48k_stereo(raw_pcm_bytes: bytes) -> np.ndarray:
    """Convert raw ffmpeg s16le 2-channel 48 kHz PCM stdout bytes to float32 [-1, 1]."""
    n_samples = (len(raw_pcm_bytes) // 4) * 2
    if n_samples == 0:
        return np.zeros((0, 2), dtype=np.float32)
    arr = np.frombuffer(raw_pcm_bytes[: n_samples * 2], dtype="<i2").reshape(-1, 2)
    return (arr.astype(np.float32)) / 32768.0
