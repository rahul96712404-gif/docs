const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const ytdl = require('ytdl-core');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
const YTDlpWrap = require('yt-dlp-wrap').default;
const { customAlphabet } = require('nanoid');

const generateId = customAlphabet('23456789abcdefghijkmnopqrstuvwxyz', 10);

const CLIP_LENGTH_SECONDS = 15; // 15-second shorts
const COOKIES_TXT_PATH = path.join(__dirname, 'cookies.txt');

class JobStore {
  constructor() {
    this.jobs = new Map();
  }
  create(initial) {
    const id = generateId();
    const job = { id, state: 'queued', progress: 0, note: 'Waiting in queue', error: null, ...initial };
    this.jobs.set(id, job);
    return job;
  }
  update(id, patch) {
    const job = this.jobs.get(id);
    if (!job) return null;
    Object.assign(job, patch);
    this.jobs.set(id, job);
    return job;
  }
  get(id) { return this.jobs.get(id); }
}

const jobs = new JobStore();

async function downloadYouTubeToFile(videoUrl, outFile, onProgress) {
  // Try ytdl-core first; fallback to yt-dlp for restricted/age/region cases
  try {
    await new Promise((resolve, reject) => {
      const requestOptions = {
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119 Safari/537.36',
          'accept-language': 'en-US,en;q=0.9',
        },
      };
      const stream = ytdl(videoUrl, {
        quality: 'highest',
        filter: 'audioandvideo',
        requestOptions,
        highWaterMark: 1 << 25,
      });
      stream.on('progress', (_chunkLen, downloadedBytes, totalBytes) => {
        if (onProgress && totalBytes) onProgress(downloadedBytes / totalBytes);
      });
      stream.on('error', reject);
      const fileStream = fs.createWriteStream(outFile);
      stream.pipe(fileStream);
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });
    return; // success via ytdl-core
  } catch (e) {
    // continue to fallback
  }

  // Fallback with yt-dlp binary (bundled); remux to mp4 to ensure ffmpeg-friendly
  const binDir = path.join(__dirname, 'bin');
  const binPath = path.join(binDir, 'yt-dlp');
  try { fs.mkdirSync(binDir, { recursive: true }); } catch {}
  if (!fs.existsSync(binPath)) {
    await YTDlpWrap.downloadFromGithub(binPath).catch(() => {});
  }

  const ytdlp = new YTDlpWrap(fs.existsSync(binPath) ? binPath : 'yt-dlp');
  await new Promise((resolve, reject) => {
    const args = [
      videoUrl,
      '--no-playlist',
      '--retries', 'infinite',
      '-f', 'bv*+ba/b',
      '--merge-output-format', 'mp4',
      '-o', outFile,
    ];
    if (fs.existsSync(COOKIES_TXT_PATH)) {
      args.push('--cookies', COOKIES_TXT_PATH);
    }
    const proxy = process.env.YTDLP_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
    if (proxy) {
      args.push('--proxy', proxy);
    }
    const proc = ytdlp.exec(args);
    proc.on('progress', progress => {
      if (onProgress && progress.percent != null) onProgress(progress.percent / 100);
    });
    proc.on('error', reject);
    proc.on('close', resolve);
  });
}

function probeDurationSeconds(filePath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'format=duration',
      '-of', 'default=nokey=1:noprint_wrappers=1',
      filePath,
    ];
    const proc = spawn(ffprobePath, args);
    let out = '';
    proc.stdout.on('data', d => out += d.toString());
    proc.stderr.on('data', d => {});
    proc.on('close', code => {
      if (code === 0) {
        const seconds = parseFloat(out.trim());
        resolve(isFinite(seconds) ? seconds : 0);
      } else {
        reject(new Error('ffprobe failed'));
      }
    });
  });
}

function segmentToClips(inputFile, outputDir, baseName, onClip) {
  return new Promise((resolve, reject) => {
    // Use segment muxer to split into 15s mp4 clips
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-i', inputFile,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k',
      '-force_key_frames', `expr:gte(t,n_forced*${CLIP_LENGTH_SECONDS})`,
      '-f', 'segment',
      '-segment_time', String(CLIP_LENGTH_SECONDS),
      '-reset_timestamps', '1',
      path.join(outputDir, `${baseName}_%03d.mp4`),
    ];

    const proc = spawn(ffmpegPath, args);

    proc.stderr.on('data', data => {
      const line = data.toString();
      // We could parse progress here if needed
    });

    proc.on('error', reject);

    proc.on('close', code => {
      if (code === 0) {
        const files = fs.readdirSync(outputDir)
          .filter(f => f.startsWith(baseName + '_') && f.endsWith('.mp4'))
          .sort();
        resolve(files);
      } else {
        reject(new Error(`ffmpeg exited with code ${code}`));
      }
    });
  });
}

async function processVideoToShorts(job, workDirs) {
  const { videoUrl } = job;
  const { tmpDir, clipsDir } = workDirs;
  const base = `job_${job.id}`;
  const inputFile = path.join(tmpDir, `${base}.mp4`);
  const outputDir = path.join(clipsDir, job.id);
  fs.mkdirSync(outputDir, { recursive: true });

  jobs.update(job.id, { state: 'downloading', note: 'Downloading video...', progress: 10 });
  await downloadYouTubeToFile(videoUrl, inputFile, p => {
    const prog = 10 + Math.round(p * 40);
    jobs.update(job.id, { progress: Math.min(60, prog) });
  });

  jobs.update(job.id, { state: 'probing', note: 'Analyzing duration...', progress: 62 });
  const duration = await probeDurationSeconds(inputFile).catch(() => 0);

  jobs.update(job.id, { state: 'segmenting', note: 'Creating 15s clips...', progress: 70 });
  const files = await segmentToClips(inputFile, outputDir, base);

  const clipCount = files.length;
  const clips = files.map((f, idx) => ({
    name: `Part ${idx + 1}`,
    filename: f,
    relPath: `${job.id}/${f}`,
    url: `/clips/${job.id}/${f}`,
  }));

  jobs.update(job.id, { state: 'completed', note: `Created ${clipCount} clips`, progress: 100, clips });

  // best-effort cleanup of tmp file
  try { fs.unlinkSync(inputFile); } catch {}
}

module.exports = {
  jobs,
  processVideoToShorts,
  CLIP_LENGTH_SECONDS,
};
