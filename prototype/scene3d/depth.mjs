// Estimates a depth map for every image in a folder with Depth Anything V2 (small),
// running locally on CPU via transformers.js. Writes <name>_depth.png next to each image
// (white = near, black = far), the input the 3D renderer displaces each image with.
import { pipeline, RawImage } from "@huggingface/transformers";
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node depth.mjs <images-dir>");

const estimator = await pipeline("depth-estimation", "onnx-community/depth-anything-v2-small", { dtype: "fp32" });
const files = fs.readdirSync(dir).filter((f) => /^beat_\d+_shot_\d+\.png$/.test(f));

for (const f of files) {
  const out = path.join(dir, f.replace(".png", "_depth.png"));
  if (fs.existsSync(out)) continue;
  const t0 = Date.now();
  const image = await RawImage.read(path.join(dir, f));
  const { depth } = await estimator(image);
  await depth.resize(image.width, image.height).then((d) => d.save(out));
  console.log(`${f} -> depth in ${Date.now() - t0}ms`);
}
