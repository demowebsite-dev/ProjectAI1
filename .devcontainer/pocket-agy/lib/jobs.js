'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function parseTimestamp(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const s = String(val).trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.max(0, parseFloat(s));
  const m = s.match(/^(?:(\d+):)?([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (!m) return fallback;
  const hrs = parseInt(m[1] || '0', 10);
  const mins = parseInt(m[2], 10);
  const secs = parseFloat(m[3]);
  return hrs * 3600 + mins * 60 + secs;
}

function formatSeconds(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = (s % 60).toFixed(2).padStart(5, '0');
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${rem}`;
}

async function probeMedia(filePath) {
  const r = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  if (r.code !== 0) {
    throw new Error(r.stderr.trim() || 'ffprobe failed');
  }
  const raw = JSON.parse(r.stdout || '{}');
  const video = (raw.streams || []).find((s) => s.codec_type === 'video') || null;
  const audio = (raw.streams || []).find((s) => s.codec_type === 'audio') || null;
  const duration = parseFloat(raw.format?.duration || video?.duration || '0') || 0;
  let fps = null;
  if (video?.avg_frame_rate && video.avg_frame_rate.includes('/')) {
    const [n, d] = video.avg_frame_rate.split('/').map(Number);
    if (d > 0) fps = Math.round((n / d) * 100) / 100;
  }
  return {
    duration,
    sizeBytes: parseInt(raw.format?.size || '0', 10) || 0,
    bitRate: parseInt(raw.format?.bit_rate || '0', 10) || 0,
    formatName: raw.format?.format_name || '',
    video: video ? {
      codec: video.codec_name,
      width: video.width,
      height: video.height,
      fps,
    } : null,
    audio: audio ? {
      codec: audio.codec_name,
      sampleRate: parseInt(audio.sample_rate || '0', 10) || null,
      channels: audio.channels || null,
    } : null,
  };
}

class MediaJobQueue {
  constructor({ workspaceRoot, safeJoin, onComplete, maxConcurrent = 1 }) {
    this.workspaceRoot = workspaceRoot;
    this.safeJoin = safeJoin;
    this.onComplete = onComplete || (() => {});
    this.maxConcurrent = Math.max(1, parseInt(maxConcurrent, 10) || 1);
    this.activeCount = 0;
    this.pendingQueue = [];
    this.jobs = [];
    this.procs = new Map();
    this.maxJobs = 50;
  }

  list() {
    return this.jobs.map((j) => this.serialize(j));
  }

  get(id) {
    const j = this.jobs.find((x) => x.id === id);
    return j ? this.serialize(j) : null;
  }

  serialize(j) {
    return {
      id: j.id,
      action: j.action,
      inputPath: j.inputPath,
      outputPath: j.outputPath,
      mentions: j.mentions,
      status: j.status,
      progress: j.progress,
      stage: j.stage,
      error: j.error,
      log: j.log,
      result: j.result,
      createdAt: j.createdAt,
      finishedAt: j.finishedAt,
    };
  }

  cancel(id) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) return null;
    if (j.status === 'running' || j.status === 'queued') {
      j.cancelled = true;
      j.status = 'cancelled';
      j.stage = 'Cancelled';
      j.finishedAt = new Date().toISOString();
      this.pendingQueue = this.pendingQueue.filter((item) => item.job.id !== id);
      const proc = this.procs.get(id);
      if (proc) {
        try { proc.kill('SIGTERM'); } catch {}
      }
    }
    return this.serialize(j);
  }

  enqueue({ inputPath, action, options = {} }) {
    const allowed = [
      'probe', 'compress-720p', 'extract-audio', 'extract-frames',
      'trim', 'reels-9x16', 'thumbnail', 'mute', 'ai-bundle',
    ];
    if (!allowed.includes(action)) {
      throw new Error(`Unsupported ffmpeg action: ${action}`);
    }
    const fullIn = this.safeJoin(this.workspaceRoot, inputPath);
    if (!fs.existsSync(fullIn) || fs.statSync(fullIn).isDirectory()) {
      throw new Error(`File not found: ${inputPath}`);
    }

    const job = {
      id: 'job_' + crypto.randomBytes(5).toString('hex'),
      action,
      inputPath: inputPath.replace(/\\/g, '/'),
      options,
      outputPath: null,
      mentions: [],
      status: 'queued',
      progress: 0,
      stage: this.activeCount >= this.maxConcurrent ? 'Waiting in queue' : 'Queued',
      error: null,
      log: '',
      result: null,
      cancelled: false,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };

    this.jobs.unshift(job);
    if (this.jobs.length > this.maxJobs) {
      this.jobs = this.jobs.slice(0, this.maxJobs);
    }

    this.pendingQueue.push({ job, fullIn });
    setImmediate(() => this._drainQueue());
    return this.serialize(job);
  }

  _drainQueue() {
    while (this.activeCount < this.maxConcurrent && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift();
      if (!next || next.job.cancelled) continue;
      this.activeCount++;
      this._run(next.job, next.fullIn).finally(() => {
        this.activeCount = Math.max(0, this.activeCount - 1);
        this._drainQueue();
      });
    }
  }

  _appendLog(job, line) {
    if (!line) return;
    job.log = (job.log + line + '\n').slice(-4000);
  }

  _runFfmpegWithProgress(job, args, expectedDuration, startPct = 0, endPct = 100) {
    return new Promise((resolve, reject) => {
      if (job.cancelled) return reject(new Error('Cancelled'));
      const fullArgs = ['-y', '-nostats', '-progress', 'pipe:1', ...args];
      const proc = spawn('ffmpeg', fullArgs);
      this.procs.set(job.id, proc);

      let outBuf = '';
      let errBuf = '';

      proc.stdout.on('data', (chunk) => {
        outBuf += chunk.toString('utf8');
        const lines = outBuf.split('\n');
        outBuf = lines.pop() || '';
        for (const l of lines) {
          const m = l.match(/^out_time_us=(\d+)/);
          if (m && expectedDuration > 0) {
            const curSec = parseInt(m[1], 10) / 1e6;
            const frac = Math.min(1, Math.max(0, curSec / expectedDuration));
            job.progress = Math.round(startPct + frac * (endPct - startPct));
          }
          if (l.trim() === 'progress=end') {
            job.progress = Math.round(endPct);
          }
        }
      });

      proc.stderr.on('data', (chunk) => {
        errBuf += chunk.toString('utf8');
        if (errBuf.length > 8000) errBuf = errBuf.slice(-4000);
      });

      proc.on('error', (err) => {
        this.procs.delete(job.id);
        reject(err);
      });

      proc.on('close', (code) => {
        this.procs.delete(job.id);
        if (job.cancelled) return reject(new Error('Cancelled'));
        if (code !== 0) {
          return reject(new Error(errBuf.trim().slice(-600) || `ffmpeg exited with code ${code}`));
        }
        resolve({ stderr: errBuf.trim() });
      });
    });
  }

  async _run(job, fullIn) {
    if (job.cancelled) return;
    job.status = 'running';
    job.stage = 'Inspecting media';

    const ext = path.extname(job.inputPath);
    const stem = job.inputPath.slice(0, job.inputPath.length - ext.length);

    try {
      const meta = await probeMedia(fullIn);
      if (job.cancelled) return;
      const duration = meta.duration || 1;

      if (job.action === 'probe') {
        job.result = meta;
        job.progress = 100;
        job.stage = 'Complete';
        job.status = 'done';
        job.finishedAt = new Date().toISOString();
        this._appendLog(job, JSON.stringify(meta, null, 2));
        this.onComplete(this.serialize(job));
        return;
      }

      if (job.action === 'compress-720p') {
        const outRel = `${stem}_720p.mp4`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        job.stage = 'Compressing to 720p';
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn,
          '-vf', 'scale=-2:720',
          '-c:v', 'libx264', '-crf', '27', '-preset', 'veryfast',
          '-c:a', 'aac', '-b:a', '128k',
          '-movflags', '+faststart',
          fullOut,
        ], duration, 5, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Created ${outRel}`);
      } else if (job.action === 'extract-audio') {
        if (!meta.audio) throw new Error('This video has no audio track.');
        const outRel = `${stem}.mp3`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        job.stage = 'Extracting MP3 audio';
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn, '-vn', '-c:a', 'libmp3lame', '-q:a', '4', fullOut,
        ], duration, 5, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Created ${outRel}`);
      } else if (job.action === 'extract-frames') {
        const outRel = `${stem}_frames`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        fs.mkdirSync(fullOut, { recursive: true });
        const interval = Math.max(1, Number(job.options.intervalSec) || (duration > 60 ? 5 : 2));
        job.stage = `Extracting frames (1 every ${interval}s)`;
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn, '-vf', `fps=1/${interval},scale=720:-2`,
          '-q:v', '4',
          path.join(fullOut, 'frame_%03d.jpg'),
        ], duration, 5, 100);
        const frames = fs.readdirSync(fullOut).filter((f) => f.endsWith('.jpg')).sort();
        job.mentions = frames.slice(0, 6).map((f) => `@${outRel}/${f}`);
        job.result = { frameCount: frames.length, frames };
        this._appendLog(job, `Extracted ${frames.length} frames into ${outRel}/`);
      } else if (job.action === 'trim') {
        const startSec = parseTimestamp(job.options.start, 0);
        const endSec = parseTimestamp(job.options.end, meta.duration || null);
        if (endSec !== null && endSec <= startSec) {
          throw new Error('Trim end time must be greater than start time.');
        }
        const outRel = `${stem}_trim.mp4`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        const expected = endSec !== null ? (endSec - startSec) : Math.max(1, duration - startSec);
        const args = ['-ss', formatSeconds(startSec), '-i', fullIn];
        if (endSec !== null) args.push('-t', formatSeconds(endSec - startSec));
        if (job.options.fastCopy) {
          args.push('-c', 'copy', '-movflags', '+faststart', fullOut);
        } else {
          args.push('-c:v', 'libx264', '-crf', '23', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', fullOut);
        }
        job.stage = 'Trimming video';
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, args, expected, 5, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Trimmed ${formatSeconds(startSec)} -> ${endSec !== null ? formatSeconds(endSec) : 'end'} => ${outRel}`);
      } else if (job.action === 'reels-9x16') {
        const outRel = `${stem}_9x16.mp4`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        job.stage = 'Converting to 9:16 Reels/Shorts';
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn,
          '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
          '-c:v', 'libx264', '-crf', '24', '-preset', 'veryfast',
          '-c:a', 'aac', '-b:a', '128k',
          '-movflags', '+faststart',
          fullOut,
        ], duration, 5, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Created vertical 9:16 video ${outRel}`);
      } else if (job.action === 'thumbnail') {
        const atSec = parseTimestamp(job.options.at, Math.min(duration * 0.1, 3));
        const outRel = `${stem}_thumb.jpg`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        job.stage = `Capturing thumbnail at ${formatSeconds(atSec)}`;
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-ss', formatSeconds(atSec), '-i', fullIn,
          '-frames:v', '1', '-q:v', '2', fullOut,
        ], 1, 10, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Created ${outRel}`);
      } else if (job.action === 'mute') {
        const outRel = `${stem}_muted.mp4`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        job.stage = 'Removing audio track';
        job.outputPath = outRel;
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn, '-c:v', 'copy', '-an', '-movflags', '+faststart', fullOut,
        ], duration, 10, 100);
        job.mentions = [`@${outRel}`];
        this._appendLog(job, `Created muted video ${outRel}`);
      } else if (job.action === 'ai-bundle') {
        const outRel = `${stem}_ai_bundle`;
        const fullOut = this.safeJoin(this.workspaceRoot, outRel);
        const framesDir = path.join(fullOut, 'frames');
        fs.mkdirSync(framesDir, { recursive: true });
        job.outputPath = outRel;
        job.progress = 8;

        // 1. Metadata
        job.stage = 'Writing metadata.json';
        const mentions = [`@${outRel}/metadata.json`];

        // 2. Audio (if present)
        let audioRel = null;
        if (meta.audio) {
          job.stage = 'Extracting compact audio.mp3';
          audioRel = `${outRel}/audio.mp3`;
          await this._runFfmpegWithProgress(job, [
            '-i', fullIn, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k',
            path.join(fullOut, 'audio.mp3'),
          ], duration, 10, 40);
          mentions.push(`@${audioRel}`);
        }

        // 3. Evenly spaced key frames (target 8 frames, min 1s)
        job.stage = 'Extracting evenly spaced key frames';
        const targetFrames = Math.min(10, Math.max(3, Math.round(duration / 5) || 3));
        const interval = Math.max(0.5, duration / targetFrames);
        await this._runFfmpegWithProgress(job, [
          '-i', fullIn, '-vf', `fps=1/${interval.toFixed(3)},scale=720:-2`,
          '-frames:v', String(targetFrames), '-q:v', '4',
          path.join(framesDir, 'frame_%02d.jpg'),
        ], duration, 40, 80);
        const frames = fs.readdirSync(framesDir).filter((f) => f.endsWith('.jpg')).sort();
        frames.slice(0, 6).forEach((f) => mentions.push(`@${outRel}/frames/${f}`));

        // 4. Optional local whisper transcript if installed
        let transcriptStatus = 'not-installed';
        if (meta.audio) {
          const wh = await execFileAsync('which', ['whisper']);
          const fwCheck = await execFileAsync('bash', ['-lc', 'python3 -c "import faster_whisper" 2>/dev/null || [ -x "$HOME/.pocket-agy/whisper-venv/bin/python" ]']);
          if (wh.code === 0) {
            job.stage = 'Transcribing audio (whisper)';
            const tr = await execFileAsync('whisper', [
              path.join(fullOut, 'audio.mp3'),
              '--model', 'base', '--output_format', 'txt', '--output_dir', fullOut,
            ]);
            if (tr.code === 0 && fs.existsSync(path.join(fullOut, 'audio.txt'))) {
              fs.renameSync(path.join(fullOut, 'audio.txt'), path.join(fullOut, 'transcript.txt'));
              transcriptStatus = 'done';
              mentions.push(`@${outRel}/transcript.txt`);
            } else {
              transcriptStatus = 'failed';
            }
          } else if (fwCheck.code === 0) {
            job.stage = 'Transcribing audio (faster-whisper)';
            const pyBin = fs.existsSync(path.join(process.env.HOME || '', '.pocket-agy/whisper-venv/bin/python'))
              ? path.join(process.env.HOME || '', '.pocket-agy/whisper-venv/bin/python')
              : 'python3';
            const trScript = `
from faster_whisper import WhisperModel
import sys
m = WhisperModel("tiny", device="cpu", compute_type="int8")
segs, _ = m.transcribe(sys.argv[1])
with open(sys.argv[2], "w", encoding="utf-8") as f:
    for s in segs:
        f.write(f"[{s.start:.1f}s] {s.text.strip()}\\n")
`;
            const tr = await execFileAsync(pyBin, ['-c', trScript, path.join(fullOut, 'audio.mp3'), path.join(fullOut, 'transcript.txt')]);
            if (tr.code === 0 && fs.existsSync(path.join(fullOut, 'transcript.txt'))) {
              transcriptStatus = 'done';
              mentions.push(`@${outRel}/transcript.txt`);
            } else {
              transcriptStatus = 'failed';
            }
          }
        }

        const bundleMeta = {
          source: job.inputPath,
          createdAt: new Date().toISOString(),
          media: meta,
          audioFile: audioRel,
          framesCount: frames.length,
          frames: frames.map((f) => `${outRel}/frames/${f}`),
          transcriptStatus,
          transcriptFile: transcriptStatus === 'done' ? `${outRel}/transcript.txt` : null,
        };
        fs.writeFileSync(path.join(fullOut, 'metadata.json'), JSON.stringify(bundleMeta, null, 2));
        job.mentions = mentions;
        job.result = bundleMeta;
        this._appendLog(job, `AI bundle ready in ${outRel}/ (${frames.length} frames, audio: ${Boolean(audioRel)}, transcript: ${transcriptStatus})`);
      }

      job.progress = 100;
      job.status = 'done';
      job.stage = 'Complete';
      job.finishedAt = new Date().toISOString();
      this.onComplete(this.serialize(job));
    } catch (err) {
      if (job.cancelled) return;
      job.status = 'error';
      job.error = err.message;
      job.stage = 'Failed';
      job.finishedAt = new Date().toISOString();
      this._appendLog(job, `ERROR: ${err.message}`);
      this.onComplete(this.serialize(job));
    }
  }
}

module.exports = { MediaJobQueue, probeMedia, parseTimestamp, formatSeconds, execFileAsync };
