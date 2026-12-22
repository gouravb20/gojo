// gojo mcp bundle build: pack a bundle source directory into a .mcpb.
//
// A bundle source is the unpacked form of a bundle: manifest.json at its root
// plus the server's files (and node_modules, when the bundle ships them). The
// archive is written the same way every time for the same files: entries in
// byte order, a fixed timestamp, normalized permissions (0644, or 0755 when the
// source file is executable) and no extra fields, so only the content decides
// the SHA-256 that a catalog pin records. The compressed bytes come from the
// zlib of the Node running gojo; a rebuild on the same Node is byte-identical,
// a different zlib may compress differently, so a pin is always the hash of the
// file that was built and committed, never of a rebuild.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { UserError } from '../errors.mjs';

export const MAX_FILES = 50000;
export const MAX_BYTES = 2 * 1024 ** 3;
const SKIP_DIRS = new Set(['.git', '.hg', '.svn']);
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db']);
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Every file under `root` as {rel, abs, mode, size}, in byte order; symlinks and special files are refused. */
export function collectBundleFiles(root) {
  const files = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name;
      const relPath = rel ? `${rel}/${name}` : name;
      const abs = path.join(dir, name);
      if (entry.isSymbolicLink()) throw new UserError(`${relPath} is a symbolic link; bundles cannot contain symlinks (copy the file instead)`);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(abs, relPath);
      } else if (entry.isFile()) {
        if (SKIP_FILES.has(name) || (!rel && name.endsWith('.mcpb'))) continue;
        const stat = fs.statSync(abs);
        files.push({ rel: relPath, abs, size: stat.size, exec: Boolean(stat.mode & 0o111) });
        if (files.length > MAX_FILES) throw new UserError(`more than ${MAX_FILES} files in ${root}; is this the right directory?`);
      } else throw new UserError(`${relPath} is not a regular file`);
    }
  };
  walk(root, '');
  files.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
  return files;
}

/** The deterministic zip of `files` (as returned by collectBundleFiles). */
export function zipFiles(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  let total = 0;
  for (const file of files) {
    const data = fs.readFileSync(file.abs);
    total += data.length;
    if (total > MAX_BYTES) throw new UserError(`the bundle would expand beyond ${MAX_BYTES} bytes`);
    const name = Buffer.from(file.rel, 'utf8');
    const flags = /^[\x20-\x7e]+$/.test(file.rel) ? 0 : 0x0800;
    const deflated = data.length ? zlib.deflateRawSync(data, { level: 9 }) : Buffer.alloc(0);
    const stored = !data.length || deflated.length >= data.length;
    const body = stored ? data : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((0o100000 | (file.exec ? 0o755 : 0o644)) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  if (files.length > 0xffff || offset + centralBytes.length > 0xfffffffe) throw new UserError('the bundle is too large for a plain zip archive');
  return Buffer.concat([...locals, centralBytes, end]);
}

/** Read and minimally check the source's manifest.json; returns {name, version, manifest}. */
export function readSourceManifest(root) {
  const file = path.join(root, 'manifest.json');
  if (!fs.existsSync(file)) throw new UserError(`${root} has no manifest.json at its root; a bundle source is the unpacked bundle`);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new UserError(`${file} is not valid JSON: ${e.message}`); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new UserError(`${file} must be a JSON object`);
  for (const key of ['name', 'version']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) throw new UserError(`${file}: '${key}' must be a non-empty string`);
  }
  return { name: manifest.name, version: manifest.version, manifest };
}

/**
 * Build `srcDir` into `outDir`/<name>-<version>-<sha8>.mcpb. Returns
 * {file, sha256, bytes, files, name, version, unchanged}.
 */
export function buildBundle(srcDir, outDir, { fileName }) {
  const root = path.resolve(srcDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new UserError(`${srcDir} is not a directory`);
  const { name, version } = readSourceManifest(root);
  const out = path.resolve(outDir);
  if (out === root || out.startsWith(`${root}${path.sep}`)) {
    throw new UserError('the output directory is inside the bundle source, so the archive would pack itself; pick another --out');
  }
  const files = collectBundleFiles(root);
  const archive = zipFiles(files);
  const sha256 = crypto.createHash('sha256').update(archive).digest('hex');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, fileName({ name, version, sha256 }));
  const unchanged = fs.existsSync(file) && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha256;
  if (!unchanged) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, archive, { mode: 0o644 });
    fs.renameSync(tmp, file);
  }
  return { file, sha256, bytes: archive.length, files: files.length, name, version, unchanged };
}
