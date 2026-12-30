'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Manages isolated Antigravity CLI (`agy`) account profiles on headless Linux hosts.
 * Each custom profile gets its own `HOME` directory under `~/.pocket-agy/profiles/<id>/`
 * so `~/.gemini/` credentials & CLI history stay separated while sharing the same workspace.
 */
class ProfileStore {
  constructor({ dataDir, defaultHomeDir, readJson, writeJsonAtomic }) {
    this.dataDir = dataDir;
    this.defaultHomeDir = defaultHomeDir;
    this.profilesRoot = path.join(dataDir, 'profiles');
    this.file = path.join(dataDir, 'profiles.json');
    this.readJson = readJson;
    this.writeJsonAtomic = writeJsonAtomic;
    fs.mkdirSync(this.profilesRoot, { recursive: true });
    this._ensureSeed();
  }

  _ensureSeed() {
    const data = this.readJson(this.file, null);
    if (!data || !Array.isArray(data.profiles) || !data.profiles.length) {
      this.writeJsonAtomic(this.file, {
        activeProfileId: 'default',
        profiles: [
          {
            id: 'default',
            label: 'Default',
            isDefault: true,
            createdAt: new Date().toISOString(),
          },
        ],
      });
    }
  }

  _hasAuthFiles(homeDir) {
    try {
      const gemDir = path.join(homeDir, '.gemini');
      if (!fs.existsSync(gemDir)) return false;
      const walk = (dir, depth = 0) => {
        if (depth > 2) return false;
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isFile() && /(oauth|token|cred|auth|session)/i.test(e.name)) {
            const st = fs.statSync(full);
            if (st.size > 0) return true;
          } else if (e.isDirectory() && e.name !== 'tmp' && e.name !== 'cache') {
            if (walk(full, depth + 1)) return true;
          }
        }
        return false;
      };
      return walk(gemDir, 0);
    } catch {
      return false;
    }
  }

  _safeId(id) {
    return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  }

  getHomeDir(profileId) {
    const clean = this._safeId(profileId);
    if (!clean || clean === 'default') return this.defaultHomeDir;
    const data = this.readJson(this.file, { profiles: [] });
    const found = (data.profiles || []).find((p) => p.id === clean);
    if (!found || found.isDefault) return this.defaultHomeDir;
    const dir = path.join(this.profilesRoot, clean);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  hasSystemKeyring() {
    return Boolean(process.env.GNOME_KEYRING_CONTROL || process.env.KWALLET_SESSION);
  }

  list() {
    this._ensureSeed();
    const data = this.readJson(this.file, { activeProfileId: 'default', profiles: [] });
    const profiles = (data.profiles || []).map((p) => {
      const home = this.getHomeDir(p.id);
      return {
        ...p,
        homeDir: p.isDefault ? '~' : `~/.pocket-agy/profiles/${p.id}`,
        signedInHint: this._hasAuthFiles(home),
      };
    });
    const activeId = profiles.some((p) => p.id === data.activeProfileId) ? data.activeProfileId : 'default';
    return {
      activeProfileId: activeId,
      keyringDetected: this.hasSystemKeyring(),
      profiles,
    };
  }

  getActiveProfileId() {
    return this.list().activeProfileId;
  }

  setActive(profileId) {
    const data = this.readJson(this.file, { activeProfileId: 'default', profiles: [] });
    const target = (data.profiles || []).find((p) => p.id === profileId);
    if (!target) {
      const err = new Error('Profile not found');
      err.status = 404;
      throw err;
    }
    data.activeProfileId = target.id;
    this.writeJsonAtomic(this.file, data);
    return this.list();
  }

  create(labelRaw) {
    const label = String(labelRaw || '').trim().slice(0, 32);
    if (!label) {
      const err = new Error('Profile name is required');
      err.status = 400;
      throw err;
    }
    const data = this.readJson(this.file, { activeProfileId: 'default', profiles: [] });
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'acc';
    const id = `${slug}_${crypto.randomBytes(2).toString('hex')}`;
    const homeDir = path.join(this.profilesRoot, id);
    fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    // Link ~/.local/bin if present so agy works inside the isolated HOME
    const defaultLocalBin = path.join(this.defaultHomeDir, '.local');
    const targetLocal = path.join(homeDir, '.local');
    try {
      if (fs.existsSync(defaultLocalBin) && !fs.existsSync(targetLocal)) {
        fs.symlinkSync(defaultLocalBin, targetLocal);
      }
    } catch {}
    const profile = {
      id,
      label,
      isDefault: false,
      createdAt: new Date().toISOString(),
    };
    data.profiles.push(profile);
    data.activeProfileId = id;
    this.writeJsonAtomic(this.file, data);
    return { profile, ...this.list() };
  }

  remove(profileId) {
    const clean = this._safeId(profileId);
    if (!clean || clean === 'default') {
      const err = new Error('Cannot delete the Default profile');
      err.status = 400;
      throw err;
    }
    const data = this.readJson(this.file, { activeProfileId: 'default', profiles: [] });
    const next = (data.profiles || []).filter((p) => p.id !== clean);
    if (next.length === (data.profiles || []).length) {
      const err = new Error('Profile not found');
      err.status = 404;
      throw err;
    }
    data.profiles = next;
    if (data.activeProfileId === clean) data.activeProfileId = 'default';
    this.writeJsonAtomic(this.file, data);
    const dir = path.join(this.profilesRoot, clean);
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
    return this.list();
  }
}

module.exports = { ProfileStore };
