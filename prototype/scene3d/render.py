"""Prototype: render one Short with the 3D scene renderer.

Inputs (in --work): images/ (Cloudflare AI images + manifest.json + *_depth.png from
depth.mjs) and audio/beat_NN.wav (one narration file per beat).

  python render.py --work work --mode depth --out work/depth.mp4
  python render.py --work work --mode flat  --out work/flat.mp4    # today's zoom-only look

Steps: soften depth maps -> build the timeline plan -> concatenate narration + whooshes
-> drive renderer.js in headless Chromium frame by frame -> pipe JPEG frames to ffmpeg.
"""
import argparse
import base64
import functools
import http.server
import json
import re
import subprocess
import threading
import time
import wave
from pathlib import Path

import imageio_ffmpeg
from PIL import Image, ImageFilter
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
FPS = 30
GAP = 0.12  # silence between beats

# What the script writer would add per beat in production: a small, validated overlay
# spec, never free-form code. Hand-written for the Hawa Mahal test script only, keyed by
# beat index -- applied only when the manifest is that script (see build_plan).
OVERLAYS_HAWA_MAHAL = {
    0: {"type": "tag", "text": "JAIPUR, INDIA", "at": 0.05},
    2: {"type": "counter", "from": 1700, "to": 1799, "label": "BUILT", "at": 0.35, "duration": 0.9},
    4: {"type": "counter", "from": 0, "to": 953, "label": "WINDOWS", "at": 0.25},
    7: {"type": "counter", "from": 90, "to": 87, "suffix": "°", "label": "LEAN · NO FOUNDATION", "at": 0.3, "duration": 0.8},
    9: {"type": "stamp", "text": "UNVERIFIED", "at": 0.45},
}
MOVES = ["orbit", "push", "truck_lr", "crane_up", "orbit_r", "pull", "truck_rl"]


def soften_depth(images_dir):
    """Dilate near regions then blur, so mesh stretching at depth edges lands on the
    background instead of tearing the foreground subject."""
    for d in images_dir.glob("*_depth.png"):
        out = d.with_name(d.name.replace("_depth.png", "_depthp.png"))
        if not out.exists():
            im = Image.open(d).convert("L").resize((512, 512), Image.LANCZOS)
            im.filter(ImageFilter.MaxFilter(7)).filter(ImageFilter.GaussianBlur(4)).save(out)


def parse_words(text):
    words, emph = [], False
    for tok in text.split():
        marks = tok.count("**")
        this = emph or marks > 0              # any marker in a token makes that token emphasised
        if marks == 1:
            emph = not emph                   # opens or closes a multi-word span
        clean = tok.replace("**", "")
        if clean:
            words.append({"text": clean.upper(), "emph": this})
    return words


def chunk_words(words):
    chunks, cur = [], []
    for w in words:
        cur.append(w)
        chars = sum(len(x["text"]) for x in cur)
        if len(cur) == 3 or chars >= 14 or re.search(r"[,.?!]$", w["text"]):
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)
    return chunks


def prepare_audio(audio_dir):
    """Cloudflare/Google TTS return MP3; the timeline needs exact durations, so convert
    each beat to WAV once (skipped if the WAV already exists)."""
    for mp3 in sorted(audio_dir.glob("beat_*.mp3")):
        wav = mp3.with_suffix(".wav")
        if not wav.exists():
            subprocess.run([FFMPEG, "-y", "-loglevel", "error", "-i", str(mp3), "-ar", "44100", "-ac", "2", str(wav)], check=True)


def write_srt(plan, path):
    def ts(x):
        ms = int(round(x * 1000))
        return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"
    cues = [c for b in plan["beats"] for c in b["chunks"]]
    lines = []
    for i, c in enumerate(cues, 1):
        text = " ".join(w["text"] for w in c["words"])
        lines += [str(i), f"{ts(c['start'])} --> {ts(c['end'])}", text, ""]
    Path(path).write_text("\n".join(lines), encoding="utf-8")


def wav_seconds(path):
    with wave.open(str(path)) as w:
        return w.getnframes() / w.getframerate()


def build_plan(work, mode):
    images = work / "images"
    manifest = json.loads((images / "manifest.json").read_text(encoding="utf-8"))
    script_path = images / "script.json"   # written by gen_images.py
    topic = json.loads(script_path.read_text(encoding="utf-8")).get("topic", "") if script_path.exists() else ""
    overlays = OVERLAYS_HAWA_MAHAL if "Hawa Mahal" in topic else {}
    beats, shots, t, mi = [], [], 0.0, 0
    for bi, beat in enumerate(manifest["beats"]):
        audio = wav_seconds(work / "audio" / f"beat_{bi:02d}.wav")
        dur = audio + GAP
        words = parse_words(beat["text"])
        weights = [len(w["text"]) + 3 for w in words]
        acc, total_w = 0.0, sum(weights)
        for w, wt in zip(words, weights):
            w["start"] = t + audio * 0.97 * acc / total_w
            acc += wt
            w["end"] = t + audio * 0.97 * acc / total_w
        chunks = [{"words": c, "start": c[0]["start"], "end": c[-1]["end"]} for c in chunk_words(words)]
        chunks[-1]["end"] = t + dur
        beats.append({"start": t, "dur": dur, "role": beat["beat_role"], "chunks": chunks, "overlay": beat.get("overlay") or overlays.get(bi)})

        n = len(beat["shots"])
        for si, s in enumerate(beat["shots"]):
            if mode == "flat":
                move = "flat_hook" if beat["beat_role"] == "hook" else "flat"
            elif bi == 0 and si == 0:
                move = "hook_punch"
            else:
                move, mi = MOVES[mi % len(MOVES)], mi + 1
            shots.append({
                "image": f"/work/images/{s['file']}",
                "depth": f"/work/images/{s['file'].replace('.png', '_depthp.png')}",
                "start": t + dur * si / n, "end": t + dur * (si + 1) / n,
                "move": move, "strength": 0.24,
                # whip between beats, quick dissolve between shots of the same beat
                "transition": None if not shots else ("dissolve" if si > 0 else "whip"),
            })
        t += dur
    return {"mode": mode, "fps": FPS, "total": t, "beats": beats, "shots": shots}


def build_audio(work, plan, out_wav):
    """Narration at each beat's start, plus a quiet whoosh on every beat change."""
    inputs, filters = [], []
    for bi, b in enumerate(plan["beats"]):
        inputs += ["-i", str(work / "audio" / f"beat_{bi:02d}.wav")]
        ms = int(b["start"] * 1000)
        filters.append(f"[{bi}:a]aresample=44100,adelay={ms}|{ms}[n{bi}]")
    n = len(plan["beats"])
    whoosh_idx = []
    if plan["mode"] != "flat":
        for bi, b in enumerate(plan["beats"][1:], start=1):
            inputs += ["-i", str(REPO / "assets" / "sfx" / "swoosh_014.mp3")]
            k = n + len(whoosh_idx)
            ms = max(0, int((b["start"] - 0.12) * 1000))
            filters.append(f"[{k}:a]aresample=44100,volume=0.35,adelay={ms}|{ms}[w{bi}]")
            whoosh_idx.append(f"[w{bi}]")
    labels = "".join(f"[n{i}]" for i in range(n)) + "".join(whoosh_idx)
    filters.append(f"{labels}amix=inputs={n + len(whoosh_idx)}:normalize=0,apad=whole_dur={plan['total']:.3f}[a]")
    subprocess.run([FFMPEG, "-y", "-loglevel", "error", *inputs, "-filter_complex", ";".join(filters),
                    "-map", "[a]", "-t", f"{plan['total']:.3f}", str(out_wav)], check=True)


def serve(root):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    handler = functools.partial(Quiet, directory=str(root))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", default="work")
    ap.add_argument("--mode", choices=["depth", "flat"], default="depth")
    ap.add_argument("--out", required=True)
    ap.add_argument("--gpu", choices=["auto", "swiftshader"], default="auto",
                    help="swiftshader = CPU-only rendering, like a GitHub Actions runner")
    ap.add_argument("--seconds", type=float, default=None, help="render only the first N seconds")
    args = ap.parse_args()

    work = (HERE / args.work).resolve()
    soften_depth(work / "images")
    prepare_audio(work / "audio")
    plan = build_plan(work, args.mode)
    write_srt(plan, Path(args.out).with_suffix(".srt"))
    total = min(plan["total"], args.seconds or plan["total"])
    audio = work / f"audio_{args.mode}.wav"
    build_audio(work, plan, audio)

    srv = serve(HERE)
    url = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
    chrome_args = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] if args.gpu == "swiftshader" else ["--use-angle=default", "--enable-gpu", "--ignore-gpu-blocklist"]

    ff = subprocess.Popen([
        FFMPEG, "-y", "-loglevel", "error",
        "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "-",
        "-i", str(audio), "-t", f"{total:.3f}",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(Path(args.out).resolve()),
    ], stdin=subprocess.PIPE)

    with sync_playwright() as p:
        browser = p.chromium.launch(args=chrome_args)
        page = browser.new_page(viewport={"width": 1080, "height": 1920})
        page.on("console", lambda m: m.type == "error" and print("page:", m.text))
        page.on("pageerror", lambda e: print("pageerror:", e))
        page.goto(url)
        page.wait_for_function("window.rendererReady === true")
        info = page.evaluate("plan => window.init(plan)", plan)
        print(f"init: {info}")
        frames = int(total * FPS)
        t0 = time.time()
        for f in range(frames):
            data_url = page.evaluate("t => window.renderFrame(t)", f / FPS)
            ff.stdin.write(base64.b64decode(data_url.split(",", 1)[1]))
            if f % 150 == 0:
                print(f"frame {f}/{frames}  {time.time() - t0:.1f}s", flush=True)
        elapsed = time.time() - t0
        browser.close()
    ff.stdin.close()
    ff.wait()
    srv.shutdown()
    print(f"rendered {frames} frames ({total:.1f}s of video) in {elapsed:.1f}s "
          f"= {elapsed / frames * 1000:.0f} ms/frame -> {args.out}")


if __name__ == "__main__":
    main()
