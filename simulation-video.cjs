"use strict";

const {execFile} = require("node:child_process");
const {mkdtemp, readFile, rm, stat, writeFile} = require("node:fs/promises");
const {tmpdir} = require("node:os");
const {join} = require("node:path");
const {promisify} = require("node:util");

const execFileAsync = promisify(execFile);
const DURATION_SECONDS = 8;
const FRAME_RATE = 24;
const MAX_VIDEO_BYTES = 8 * 1024 * 1024;

async function encodeSimulationVideo(gif, frameCount) {
  const directory = await mkdtemp(join(tmpdir(), "organ-simulation-"));
  try {
    const input = join(directory, "animation.gif");
    const output = join(directory, "simulation.mp4");
    const filters = [
      "scale=w='max(2,trunc(min(iw,640)/2)*2)':h=-2",
      "setsar=1",
      "format=yuv420p",
      // Hold the final image long enough for minterpolate to emit the last interval.
      "tpad=stop_mode=clone:stop=2",
      "settb=AVTB",
      `setpts=N*${DURATION_SECONDS}/(${frameCount}*TB)`,
      `minterpolate=fps=${FRAME_RATE}:mi_mode=mci:mc_mode=aobmc:me_mode=bilat:me=epzs:search_param=64:vsbmc=1`
    ];

    await writeFile(input, gif);
    await execFileAsync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_threads", "1", "-threads", "1",
      "-f", "gif", "-protocol_whitelist", "file", "-ignore_loop", "1", "-i", input,
      "-vf", filters.join(","), "-t", String(DURATION_SECONDS), "-an",
      "-c:v", "libx264", "-threads", "2", "-preset", "fast", "-crf", "19",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", output
    ], {timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024, windowsHide: true});
    const {size} = await stat(output);
    if (!size || size > MAX_VIDEO_BYTES) throw new Error("The simulation video has an unexpected size.");
    return "data:video/mp4;base64," + (await readFile(output)).toString("base64");
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

module.exports = {encodeSimulationVideo};
