"""Prototype: synthesize one narration MP3 per beat with production's own TTS
(pipeline/tts.py -- Google Chirp3-HD), so the 3D renderer prototype is judged with the
real voice instead of a local placeholder."""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from pipeline import tts  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    script = json.loads(Path(args.script).read_text(encoding="utf-8"))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    for i, beat in enumerate(script["beats"]):
        tts.synthesize(beat["text"].replace("**", ""), out / f"beat_{i:02d}.mp3")
        print(f"beat {i}: {beat['text']}", flush=True)


if __name__ == "__main__":
    main()
