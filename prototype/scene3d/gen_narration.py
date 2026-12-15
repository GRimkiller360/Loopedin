"""Prototype: synthesize one narration MP3 per beat with production's own TTS module
(pipeline/tts.py), once per requested voice, so voices can be compared by ear on the
same script. Writes <out>/<voice-slug>/beat_NN.mp3. A voice that fails (e.g. a partner
model not covered by the free tier) is reported and skipped, not fatal."""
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
    ap.add_argument("--provider", default="cloudflare")
    ap.add_argument("--voices", default="", help="comma-separated TTS_VOICE values, e.g. aura:draco,inworld:Dennis")
    args = ap.parse_args()

    script = json.loads(Path(args.script).read_text(encoding="utf-8"))
    voices = [v.strip() for v in args.voices.split(",") if v.strip()] or [None]
    ok = 0
    for voice in voices:
        out = Path(args.out) / (voice or args.provider).replace(":", "_")
        out.mkdir(parents=True, exist_ok=True)
        try:
            for i, beat in enumerate(script["beats"]):
                text = beat["text"].replace("**", "")
                if args.provider == "cloudflare":
                    audio = tts.synthesize_cloudflare(text, voice)
                else:
                    audio = tts.PROVIDERS[args.provider](text)
                (out / f"beat_{i:02d}.mp3").write_bytes(audio)
            print(f"{voice}: ok ({len(script['beats'])} beats)", flush=True)
            ok += 1
        except Exception as e:  # keep going so one unavailable voice doesn't sink the test
            print(f"::warning::{voice}: FAILED -- {e}", flush=True)
    if not ok:
        sys.exit("every voice failed")


if __name__ == "__main__":
    main()
