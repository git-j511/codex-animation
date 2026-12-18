"""Render Codex-Boot or Codex-Warp to an MP4 and a self-contained HTML player."""
import argparse
import base64
import os
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

import av
import numpy as np

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "src"
W, H, FPS, COUNT = 1920, 1080, 60, 450


def frame_stream(scene, jobs):
    """Render in parallel, but keep only a few uncompressed frames in memory."""
    command = ["node", str(SOURCE / "frames.cjs"), scene, str(FPS), str(COUNT), str(jobs)]
    with subprocess.Popen(command, stdout=subprocess.PIPE) as proc:
        try:
            for number in range(COUNT):
                pixels = proc.stdout.read(W * H * 3)
                if len(pixels) != W * H * 3:
                    raise RuntimeError(f"Short read at frame {number}. Check the Node.js log.")
                rgb = np.frombuffer(pixels, np.uint8).reshape(H, W, 3)
                frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
                frame = frame.reformat(format="yuv420p", dst_colorspace=1)
                frame.pts = number
                frame.time_base = Fraction(1, FPS)
                yield frame
                if (number + 1) % 30 == 0:
                    print(f"{scene}  {number + 1}/{COUNT}", flush=True)
            status = proc.wait()
            if status:
                raise subprocess.CalledProcessError(status, command)
        finally:
            if proc.poll() is None:
                proc.terminate()


def audio_packets(stream):
    from src.fx import pcm
    samples = pcm.T.astype(np.float32) / 32768
    if samples.shape != (2, 360000):
        raise ValueError("Expected 7.5 seconds of 48 kHz stereo effects")
    for offset in range(0, samples.shape[1], 1024):
        block = np.ascontiguousarray(samples[:, offset:offset + 1024])
        chunk = av.AudioFrame.from_ndarray(block, format="fltp", layout="stereo")
        chunk.sample_rate = 48000
        chunk.time_base = Fraction(1, 48000)
        chunk.pts = offset
        yield from stream.encode(chunk)
    yield from stream.encode()


def encode(path, scene, jobs):
    with av.open(str(path), "w", options={"movflags": "+faststart"}) as out:
        out.metadata["title"] = "Codex · 跃迁" if scene == "warp" else "Codex"
        video = out.add_stream("libx264", rate=FPS)
        video.width, video.height, video.pix_fmt = W, H, "yuv420p"
        video.thread_count = 5
        video.codec_context.color_primaries = 1
        video.codec_context.colorspace = 1
        video.codec_context.color_trc = 1
        video.options = {
            "preset": "fast", "crf": "14",
            "x264-params": "keyint=90:aq-mode=3:aq-strength=0.95:deblock=-1,-1:"
                           "colorprim=bt709:transfer=bt709:colormatrix=bt709",
        }
        # 先压缩音效。只保留压缩数据，按解码时间戳将音视频交错封装。
        packets = []
        if scene == "warp":
            audio = out.add_stream("aac", rate=48000)
            audio.layout = "stereo"
            audio.bit_rate = 256000
            packets.extend(audio_packets(audio))
        for frame in frame_stream(scene, jobs):
            packets.extend(video.encode(frame))
        packets.extend(video.encode())
        for packet in sorted(packets, key=lambda item: item.dts * item.time_base):
            out.mux(packet)


def export(scene, jobs, dest):
    name = "Codex-" + scene.capitalize()
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        mp4 = Path(tmp) / (name + ".mp4")
        html = Path(tmp) / (name + ".html")
        encode(mp4, scene, jobs)
        with av.open(str(mp4)) as movie:
            video = movie.streams.video[0]
            if (video.frames, video.average_rate, video.width, video.height) != (COUNT, FPS, W, H):
                raise RuntimeError("Unexpected video format")
            if len(movie.streams.audio) != int(scene == "warp"):
                raise RuntimeError("Unexpected number of sound tracks")
        template = (SOURCE / f"{scene}.html").read_text(encoding="utf-8")
        if template.count("{{VIDEO}}") != 1:
            raise ValueError("Expected a single video placeholder in the player")
        payload = base64.b64encode(mp4.read_bytes()).decode("ascii")
        html.write_text(template.replace("{{VIDEO}}", payload), encoding="utf-8", newline="\n")
        for item in (mp4, html):
            print(item.replace(dest / item.name))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scene", nargs="?", choices=["warp", "boot", "all"], default="warp")
    parser.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    parser.add_argument("--out", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    if not 1 <= args.jobs <= 16:
        parser.error("Choose 1 to 16 workers")
    args.out.mkdir(parents=True, exist_ok=True)
    for scene in (["warp", "boot"] if args.scene == "all" else [args.scene]):
        export(scene, args.jobs, args.out)


if __name__ == "__main__":
    main()
