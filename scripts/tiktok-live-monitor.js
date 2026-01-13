#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

// Usage:
// TIKTOK_USERNAME=account node scripts/tiktok-live-monitor.js
// Optional: TIKTOK_COOKIE (helps avoid 403), CHECK_INTERVAL_SEC, OUTPUT_DIR,
// SEGMENT_MIN_SEC, SEGMENT_MAX_SEC, SEGMENT_TARGET_SEC, SEGMENT_RANDOM,
// SEGMENT_REENCODE, KEEP_SOURCE, RUN_ONCE, FFMPEG_PATH, FFPROBE_PATH.

// Step 1: Read configuration from env or args so the script stays lightweight.
const config = loadConfig();

if (!config.username) {
  console.error("Missing username. Set TIKTOK_USERNAME or pass --username <name>.");
  process.exit(1);
}

if (!globalThis.fetch) {
  console.error("Missing fetch API. Use Node 18+ or a runtime that supports fetch.");
  process.exit(1);
}

assertCommandAvailable(config.ffmpegPath, "ffmpeg");
assertCommandAvailable(config.ffprobePath, "ffprobe");

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

async function main() {
  const outputRoot = path.resolve(config.outputDir);
  await ensureDir(outputRoot);

  log(`Monitoring @${config.username} for live sessions.`);

  // Step 2: Poll TikTok until the account goes live.
  while (true) {
    const liveInfo = await getLiveInfo(config);
    if (!liveInfo.isLive) {
      log(`No live detected. Checking again in ${config.checkIntervalSec}s.`);
      await sleep(config.checkIntervalSec * 1000);
      continue;
    }

    if (!liveInfo.streamUrl) {
      log("Live detected but stream URL is missing. Retrying soon.");
      await sleep(config.checkIntervalSec * 1000);
      continue;
    }

    const session = createSession(config, liveInfo, outputRoot);

    // Step 3: Record the live stream into a single source file.
    await recordLiveStream(liveInfo.streamUrl, session.recordingPath, config);

    if (!fs.existsSync(session.recordingPath)) {
      log("Recording file not found. Skipping segmenting.");
    } else if (fs.statSync(session.recordingPath).size === 0) {
      log("Recording file is empty. Skipping segmenting.");
    } else {
      // Step 4: Split the source file into 5-10 minute segments.
      const segments = await splitRecording(session.recordingPath, session, config);

      // Step 5: Write a manifest so segments are ready to republish.
      await writeManifest(session, liveInfo, segments);
    }

    // Step 6: Remove the source file to save disk space.
    if (!config.keepSource && fs.existsSync(session.recordingPath)) {
      await fs.promises.unlink(session.recordingPath);
    }

    log(`Session complete: ${session.sessionLabel}`);

    if (config.runOnce) {
      break;
    }

    await sleep(config.checkIntervalSec * 1000);
  }
}

function loadConfig() {
  const args = process.argv.slice(2);
  const usernameArg = readArgValue(args, "--username") ?? readFirstArg(args);
  const outputArg = readArgValue(args, "--output");

  const segmentMinSec = clampNumber(
    readEnvNumber("SEGMENT_MIN_SEC", 300),
    60,
    3600
  );
  const segmentMaxSec = clampNumber(
    readEnvNumber("SEGMENT_MAX_SEC", 600),
    60,
    3600
  );
  const normalizedMin = Math.min(segmentMinSec, segmentMaxSec);
  const normalizedMax = Math.max(segmentMinSec, segmentMaxSec);

  return {
    username: readEnvString("TIKTOK_USERNAME", usernameArg),
    userAgent: readEnvString("TIKTOK_USER_AGENT", DEFAULT_USER_AGENT),
    cookie: readEnvString("TIKTOK_COOKIE", ""),
    checkIntervalSec: clampNumber(readEnvNumber("CHECK_INTERVAL_SEC", 30), 5, 600),
    outputDir: outputArg ?? readEnvString("OUTPUT_DIR", "storage/tiktok-live"),
    segmentMinSec: normalizedMin,
    segmentMaxSec: normalizedMax,
    segmentTargetSec: clampNumber(
      readEnvNumber("SEGMENT_TARGET_SEC", 480),
      normalizedMin,
      normalizedMax
    ),
    segmentRandom: readEnvBool("SEGMENT_RANDOM", false),
    segmentReencode: readEnvBool("SEGMENT_REENCODE", false),
    keepSource: readEnvBool("KEEP_SOURCE", false),
    runOnce: readEnvBool("RUN_ONCE", false),
    ffmpegPath: readEnvString("FFMPEG_PATH", "ffmpeg"),
    ffprobePath: readEnvString("FFPROBE_PATH", "ffprobe"),
  };
}

function readEnvString(name, fallback) {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : fallback ?? "";
}

function readEnvNumber(name, fallback) {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readEnvBool(name, fallback) {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }
  return ["1", "true", "yes", "y", "on"].includes(value.toLowerCase());
}

function readArgValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1 || index === args.length - 1) {
    return null;
  }
  return args[index + 1];
}

function readFirstArg(args) {
  for (const arg of args) {
    if (!arg.startsWith("-")) {
      return arg;
    }
  }
  return null;
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function createSession(config, liveInfo, outputRoot) {
  const timestamp = formatTimestamp(new Date());
  const sessionLabel = sanitizeLabel(`${config.username}_${timestamp}`);
  const sessionDir = path.join(outputRoot, sessionLabel);
  const segmentsDir = path.join(sessionDir, "segments");
  const recordingPath = path.join(sessionDir, `${sessionLabel}.mp4`);
  const manifestPath = path.join(sessionDir, "manifest.json");

  return {
    sessionLabel,
    sessionDir,
    segmentsDir,
    recordingPath,
    manifestPath,
    startedAt: new Date().toISOString(),
    roomId: liveInfo.roomId ?? null,
  };
}

function sanitizeLabel(value) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function formatTimestamp(date) {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}_${hh}${min}${ss}`;
}

async function getLiveInfo(config) {
  const headers = buildHeaders(config);

  // Step 2a: Try the live detail API first.
  const detailInfo = await fetchLiveDetail(config.username, headers);
  if (detailInfo?.isLive) {
    if (detailInfo.streamUrl) {
      return detailInfo;
    }
    if (detailInfo.roomId) {
      const roomInfo = await fetchRoomInfo(detailInfo.roomId, headers);
      return { ...detailInfo, ...roomInfo };
    }
  }

  // Step 2b: Fallback to parsing the live page if the API fails.
  const pageInfo = await fetchLiveFromPage(config.username, headers);
  if (pageInfo?.isLive && pageInfo.roomId) {
    const roomInfo = await fetchRoomInfo(pageInfo.roomId, headers);
    return { ...pageInfo, ...roomInfo };
  }

  return { isLive: false };
}

function buildHeaders(config) {
  const headers = {
    "user-agent": config.userAgent,
    accept: "application/json,text/html,application/xhtml+xml",
    "accept-language": "en-US,en;q=0.9",
  };

  if (config.cookie) {
    headers.cookie = config.cookie;
  }

  return headers;
}

async function fetchLiveDetail(username, headers) {
  const url = `https://www.tiktok.com/api/live/detail/?aid=1988&uniqueId=${encodeURIComponent(
    username
  )}`;
  const json = await fetchJson(url, headers);
  if (!json) {
    return null;
  }

  const data = json.data ?? json?.body?.data ?? json?.data?.roomInfo ?? null;
  if (!data) {
    return null;
  }

  const roomId = data.room_id ?? data.roomId ?? data?.roomInfo?.room_id ?? null;
  const status =
    data.status ??
    data.live_status ??
    data.liveStatus ??
    data?.roomInfo?.status ??
    null;

  const streamUrl =
    data?.stream_url?.hls_pull_url ??
    data?.stream_url?.flv_pull_url ??
    data?.stream_url?.rtmp_pull_url ??
    null;

  const isLive =
    Boolean(streamUrl) ||
    Boolean(roomId && Number(roomId) > 0) ||
    status === 2 ||
    status === 1;

  return { isLive, roomId, streamUrl, raw: json };
}

async function fetchLiveFromPage(username, headers) {
  const url = `https://www.tiktok.com/@${encodeURIComponent(username)}/live`;
  const html = await fetchText(url, headers);
  if (!html) {
    return null;
  }

  const roomId = extractRoomIdFromHtml(html);
  if (!roomId || Number(roomId) === 0) {
    return { isLive: false };
  }

  return { isLive: true, roomId };
}

function extractRoomIdFromHtml(html) {
  const roomIdMatch =
    html.match(/"roomId":"?(\d+)"/) ?? html.match(/"room_id":"?(\d+)"/);

  return roomIdMatch ? roomIdMatch[1] : null;
}

async function fetchRoomInfo(roomId, headers) {
  const url = `https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id=${encodeURIComponent(
    roomId
  )}`;
  const json = await fetchJson(url, headers);
  if (!json) {
    return { isLive: false, roomId };
  }

  const data = json.data ?? json?.body?.data ?? null;
  const streamUrl =
    data?.stream_url?.hls_pull_url ??
    data?.stream_url?.flv_pull_url ??
    data?.stream_url?.rtmp_pull_url ??
    null;
  const status = data?.status ?? data?.live_status ?? null;
  const isLive = Boolean(streamUrl) || status === 2 || status === 1;

  return { isLive, roomId, streamUrl, raw: json };
}

async function fetchJson(url, headers) {
  try {
    const response = await fetch(url, { headers });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch (error) {
    log(`Fetch error: ${error.message}`);
    return null;
  }
}

async function fetchText(url, headers) {
  try {
    const response = await fetch(url, { headers });
    if (!response.ok) {
      return null;
    }
    return await response.text();
  } catch (error) {
    log(`Fetch error: ${error.message}`);
    return null;
  }
}

async function recordLiveStream(streamUrl, recordingPath, config) {
  await ensureDir(path.dirname(recordingPath));

  log(`Recording live stream to ${recordingPath}`);

  return new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-i",
      streamUrl,
      "-c",
      "copy",
      "-bsf:a",
      "aac_adtstoasc",
      recordingPath,
    ];

    const child = spawn(config.ffmpegPath, args, { stdio: "inherit" });

    const handleExit = (code) => {
      if (code === 0) {
        resolve();
      } else {
        log(`ffmpeg exited with code ${code}.`);
        resolve();
      }
    };

    child.on("error", reject);
    child.on("close", handleExit);
  });
}

async function splitRecording(recordingPath, session, config) {
  await ensureDir(session.segmentsDir);

  const durationSec = await probeDuration(recordingPath, config.ffprobePath);
  if (!durationSec || durationSec <= 0) {
    log("Unable to detect recording duration.");
    return [];
  }

  log(`Recording duration: ${Math.round(durationSec)} seconds.`);

  const segments = [];
  let startSec = 0;
  let index = 1;

  while (startSec < durationSec - 0.5) {
    const remaining = durationSec - startSec;
    const segmentDuration = chooseSegmentDuration(remaining, config);
    const outputName = `segment_${String(index).padStart(3, "0")}.mp4`;
    const outputPath = path.join(session.segmentsDir, outputName);

    await createSegment(
      recordingPath,
      outputPath,
      startSec,
      segmentDuration,
      config
    );

    segments.push({
      file: path.relative(session.sessionDir, outputPath).replace(/\\/g, "/"),
      startSec: Math.round(startSec),
      durationSec: Math.round(segmentDuration),
      suggestedTitle: `${config.username} Live - Part ${index}`,
    });

    startSec += segmentDuration;
    index += 1;
  }

  return segments;
}

function chooseSegmentDuration(remaining, config) {
  if (remaining <= config.segmentMaxSec) {
    return remaining;
  }
  if (config.segmentRandom) {
    return (
      Math.floor(
        Math.random() * (config.segmentMaxSec - config.segmentMinSec + 1)
      ) + config.segmentMinSec
    );
  }
  return config.segmentTargetSec;
}

async function createSegment(
  recordingPath,
  outputPath,
  startSec,
  durationSec,
  config
) {
  const args = [
    "-y",
    "-ss",
    String(startSec),
    "-t",
    String(durationSec),
    "-i",
    recordingPath,
  ];

  if (config.segmentReencode) {
    args.push(
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-b:a",
      "128k"
    );
  } else {
    args.push("-c", "copy");
  }

  args.push("-avoid_negative_ts", "make_zero", outputPath);

  await runCommand(config.ffmpegPath, args);
}

async function probeDuration(recordingPath, ffprobePath) {
  const args = [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    recordingPath,
  ];
  const result = spawnSync(ffprobePath, args, { encoding: "utf8" });
  if (result.status !== 0 || !result.stdout) {
    return null;
  }
  const value = Number(result.stdout.trim());
  return Number.isFinite(value) ? value : null;
}

async function writeManifest(session, liveInfo, segments) {
  const manifest = {
    username: config.username,
    roomId: liveInfo.roomId ?? null,
    startedAt: session.startedAt,
    segments,
  };

  await fs.promises.writeFile(
    session.manifestPath,
    JSON.stringify(manifest, null, 2)
  );

  log(`Manifest written to ${session.manifestPath}`);
}

async function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

function assertCommandAvailable(command, label) {
  const result = spawnSync(command, ["-version"], { stdio: "ignore" });
  if (result.error || result.status !== 0) {
    console.error(`Missing ${label}. Install it and ensure it is on PATH.`);
    process.exit(1);
  }
}

async function ensureDir(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

function log(message) {
  const stamp = new Date().toISOString();
  console.log(`[${stamp}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
