"""Check every exported frame and compare the offline player with its MP4."""
import argparse
import base64
from pathlib import Path

import av
import numpy as np


def verify(folder, name):
    video_path = folder / (name + ".mp4")
    page = (folder / (name + ".html")).read_text(encoding="utf-8")
    data = page.split("data:video/mp4;base64,", 1)[1].split('"', 1)[0]
    assert base64.b64decode(data, validate=True) == video_path.read_bytes(), "HTML payload mismatch"

    with av.open(str(video_path)) as movie:
        video = movie.streams.video[0]
        assert (video.width, video.height, video.average_rate) == (1920, 1080, 60)
        assert len(movie.streams.audio) == int(name == "Codex-Warp")
        count = 0
        for index, frame in enumerate(movie.decode(video=0)):
            assert abs(frame.time - index / 60) < 1e-5, f"Unexpected timestamp at frame {index}"
            count += 1
        assert count == 450, f"Decoded {count} frames"

    if name == "Codex-Warp":
        with av.open(str(video_path)) as movie:
            track = movie.streams.audio[0]
            assert track.rate == 48000 and track.channels == 2
            assert abs(track.duration * track.time_base - 7.5) < 0.001
            samples = np.concatenate([frame.to_ndarray() for frame in movie.decode(audio=0)], axis=1)
            assert 0 < np.max(np.abs(samples)) < 1, "Check audio level"
    print(f"{name} OK · 450 frames · 7.5 s · embedded MP4 verified")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parent / "dist")
    parser.add_argument("scene", choices=["all", "boot", "warp"], nargs="?", default="all")
    args = parser.parse_args()
    for scene in (["boot", "warp"] if args.scene == "all" else [args.scene]):
        verify(args.out, "Codex-" + scene.capitalize())
