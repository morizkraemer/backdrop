/**
 * Huge photos (a 200 MP phone shot) make mpv use gigabytes of memory to show
 * them, enough to get it killed. Stills above MAX_PIXELS are scaled down in
 * place, keeping their file name and format, so ids, cues and thumbnails stay
 * valid. The cap is on area, not on a side, so a wide panorama still covers the
 * 2304x768 wall in fill mode. Optional like the rest of the ffmpeg features: if
 * ffmpeg isn't installed the file is kept as it is.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_PIXELS = 4096 * 4096;
// GIFs can be animated, and rescaling one this way would keep only a frame
const SCALABLE = ['jpg', 'jpeg', 'png', 'webp', 'bmp'];
// Decoding a 200 MP JPEG takes a while
const TIMEOUT = 120000;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: TIMEOUT }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function probeSize(filePath) {
  const out = await run('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0',
    filePath,
  ]);
  const [w, h] = out.trim().split(',').map(Number);
  return w > 0 && h > 0 ? { w, h } : null;
}

// The size to scale w x h to so it fits in MAX_PIXELS, or null if it already does
function targetSize(w, h) {
  if (w * h <= MAX_PIXELS) return null;
  const k = Math.sqrt(MAX_PIXELS / (w * h));
  // even sides: some encoders (yuv420 JPEG) want them
  return { w: Math.max(2, Math.floor((w * k) / 2) * 2), h: Math.max(2, Math.floor((h * k) / 2) * 2) };
}

/**
 * Scales uploadsDir/filename down in place if it is a still above MAX_PIXELS.
 * Resolves to the stored { filename, size }; on any failure the original stays.
 */
async function limitImage(uploadsDir, filename, size) {
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (!SCALABLE.includes(ext)) return { filename, size };
  const filePath = path.resolve(uploadsDir, filename);
  if (!fs.existsSync(filePath)) return { filename, size };
  // same extension, so ffmpeg picks the same format
  const tmpPath = path.resolve(uploadsDir, `.limit-${path.basename(filename)}`);
  try {
    const dims = await probeSize(filePath);
    const target = dims && targetSize(dims.w, dims.h);
    if (!target) return { filename, size };
    await run('ffmpeg', [
      '-y', '-v', 'error',
      '-i', filePath,
      '-frames:v', '1',
      '-vf', `scale=${target.w}:${target.h}:flags=lanczos`,
      ...(ext === 'jpg' || ext === 'jpeg' ? ['-q:v', '2'] : []),
      '-update', '1',
      tmpPath,
    ]);
    fs.renameSync(tmpPath, filePath);
    const newSize = fs.statSync(filePath).size;
    console.log(`Scaled ${filename} from ${dims.w}x${dims.h} to ${target.w}x${target.h}`);
    return { filename, size: newSize };
  } catch (e) {
    fs.rmSync(tmpPath, { force: true });
    console.warn(`Image limit failed for ${filename}:`, e.code === 'ENOENT' ? 'ffmpeg not installed' : e.message);
    return { filename, size };
  }
}

module.exports = { limitImage, targetSize, MAX_PIXELS };
