import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { extname, resolve } from "node:path";

const [download, expectedDigest] = process.argv.slice(2);
if (!download || (expectedDigest && !/^[a-f0-9]{64}$/i.test(expectedDigest))) {
  process.stderr.write("Usage: node scripts/verify-langdock-video-pilot.mjs <downloaded.mp4> [artifact SHA-256]\n");
  process.exit(2);
}

try {
  const file = resolve(download);
  const stats = statSync(file);
  const { size } = stats;
  if (!stats.isFile() || size === 0 || extname(file).toLowerCase() !== ".mp4") {
    throw new Error("Expected a non-empty downloaded MP4.");
  }
  const probe = JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-show_streams", "-show_format", "-of", "json", file,
  ], { encoding:"utf8", timeout:15_000 }));
  const picture = probe.streams.find(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
  const audio = probe.streams.some(stream => stream.codec_type === "audio");
  const duration = Number(probe.format.duration);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const failed = [];
  if (!probe.format.format_name.split(",").includes("mp4")) failed.push("MP4 container");
  if (picture?.width !== 1080 || picture.height !== 1920) failed.push("1080 × 1920 video");
  if (!Number.isFinite(duration) || duration < 29 || duration > 31) failed.push("29–31 second duration");
  if (!audio) failed.push("audio stream");
  if (expectedDigest && sha256 !== expectedDigest.toLowerCase()) failed.push("published artifact SHA-256");
  console.log(JSON.stringify({ width:picture?.width, height:picture?.height, duration, audio, bytes:size, sha256, failed },null,2));
  if (failed.length) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
