'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class ChunkedUploadStore {
  constructor({ chunksRoot, workspaceRoot, safeJoin, sanitizeFilename }) {
    this.chunksRoot = chunksRoot;
    this.workspaceRoot = workspaceRoot;
    this.safeJoin = safeJoin;
    this.sanitizeFilename = sanitizeFilename;
    fs.mkdirSync(this.chunksRoot, { recursive: true });
  }

  _dir(id) {
    if (!/^up_[a-f0-9]{12}$/.test(id)) {
      const err = new Error('Invalid upload ID');
      err.status = 400;
      throw err;
    }
    return path.join(this.chunksRoot, id);
  }

  _metaPath(id) {
    return path.join(this._dir(id), 'meta.json');
  }

  _partPath(id) {
    return path.join(this._dir(id), 'data.part');
  }

  init({ filename, dir = 'uploads', totalSize = 0 }) {
    const cleanDir = String(dir || 'uploads').split('/').filter((p) => p && p !== '.' && p !== '..').join('/') || 'uploads';
    const safeName = this.sanitizeFilename(filename);
    const size = Math.max(0, Number(totalSize) || 0);
    if (size > 10 * 1024 * 1024 * 1024) {
      const err = new Error('File exceeds 10 GiB limit');
      err.status = 413;
      throw err;
    }
    const id = 'up_' + crypto.randomBytes(6).toString('hex');
    const upDir = this._dir(id);
    fs.mkdirSync(upDir, { recursive: true });
    const meta = {
      id,
      filename: safeName,
      dir: cleanDir,
      totalSize: size,
      received: 0,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(this._metaPath(id), JSON.stringify(meta, null, 2));
    fs.writeFileSync(this._partPath(id), Buffer.alloc(0));
    return meta;
  }

  status(id) {
    const metaPath = this._metaPath(id);
    if (!fs.existsSync(metaPath)) {
      const err = new Error('Upload session not found');
      err.status = 404;
      throw err;
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const partPath = this._partPath(id);
    const actualSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    meta.received = actualSize;
    return meta;
  }

  writeChunk(id, offset, buffer) {
    const meta = this.status(id);
    const partPath = this._partPath(id);
    const off = Number(offset);
    if (!Number.isFinite(off) || off < 0) {
      const err = new Error('Invalid chunk offset');
      err.status = 400;
      throw err;
    }
    if (off > meta.received) {
      const err = new Error(`Offset mismatch: expected <= ${meta.received}, got ${off}`);
      err.status = 409;
      err.expectedOffset = meta.received;
      throw err;
    }
    const fd = fs.openSync(partPath, 'r+');
    try {
      fs.writeSync(fd, buffer, 0, buffer.length, off);
    } finally {
      fs.closeSync(fd);
    }
    const newSize = fs.statSync(partPath).size;
    meta.received = newSize;
    fs.writeFileSync(this._metaPath(id), JSON.stringify(meta, null, 2));
    return meta;
  }

  complete(id) {
    const meta = this.status(id);
    const partPath = this._partPath(id);
    const finalSize = fs.statSync(partPath).size;
    if (meta.totalSize > 0 && finalSize !== meta.totalSize) {
      const err = new Error(`Incomplete upload: received ${finalSize} of ${meta.totalSize} bytes`);
      err.status = 400;
      err.expectedOffset = finalSize;
      throw err;
    }
    const targetDir = this.safeJoin(this.workspaceRoot, meta.dir);
    fs.mkdirSync(targetDir, { recursive: true });
    let finalName = meta.filename;
    const relPath = `${meta.dir}/${finalName}`;
    const fullTarget = this.safeJoin(this.workspaceRoot, relPath);
    // Copy + unlink handles cross-device moves safely (/home vs /data)
    fs.copyFileSync(partPath, fullTarget);
    fs.rmSync(this._dir(id), { recursive: true, force: true });
    return {
      ok: true,
      file: {
        name: finalName,
        path: relPath,
        size: finalSize,
        mention: `@${relPath}`,
      },
    };
  }

  abort(id) {
    const upDir = this._dir(id);
    if (fs.existsSync(upDir)) fs.rmSync(upDir, { recursive: true, force: true });
    return { ok: true };
  }
}

module.exports = { ChunkedUploadStore };
