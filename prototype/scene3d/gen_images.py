"""Prototype: generate the Cloudflare AI images for one already-published script, so the
3D scene renderer (prototype/scene3d) can be tested on real pipeline images.

Reads a script JSON (e.g. pulled from git history), generates `--shots` images per beat
with exactly the same prompt path production uses (broll._prompt_for_shot +
ai_broll.generate_image), and writes them plus a manifest.json to --out.
"""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from pipeline import ai_broll, broll  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--script", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--shots", type=int, default=2)
    args = ap.parse_args()

    script = json.loads(Path(args.script).read_text(encoding="utf-8"))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    manifest = {"title": script["title"], "beats": []}

    for bi, beat in enumerate(script["beats"]):
        shots = []
        for si in range(args.shots):
            prompt = broll._prompt_for_shot(beat["broll_query"], si)
            name = f"beat_{bi:02d}_shot_{si:02d}.png"
            print(f"[{bi}.{si}] {prompt}", flush=True)
            ai_broll.generate_image(prompt, out / name)
            shots.append({"file": name, "prompt": prompt})
        manifest["beats"].append({**beat, "shots": shots})

    (out / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    (out / "script.json").write_text(json.dumps(script, indent=2), encoding="utf-8")
    print(f"done: {sum(len(b['shots']) for b in manifest['beats'])} images in {out}")


if __name__ == "__main__":
    main()
