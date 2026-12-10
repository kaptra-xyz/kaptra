// The service keeps its books in one JSON file, written atomically, and the
// uploaded logos as files next to it. The chain is not involved: the list of
// verified tokens is a decision of the Kaptra team about its own sites.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_SETTINGS = {
  mode: 'auto',        // auto: clear cases are decided by the rules and the AI, the rest wait for a person; manual: a person decides all
  approveBelow: 25,    // auto mode: the AI's risk (0-100) at or under which an application with no warnings is approved
  rejectAbove: 75,     // auto mode: the AI's risk at or over which it is rejected
  team: [],            // Kaptra addresses of the team: their applications are approved at once as official tokens
};

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = dir ? path.join(dir, 'review.json') : null;
    this.data = { applications: {}, tokens: {}, settings: { ...DEFAULT_SETTINGS }, log: [] };
    if (this.file && fs.existsSync(this.file)) {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = { ...this.data, ...j, settings: { ...DEFAULT_SETTINGS, ...(j.settings || {}) } };
    }
    this.logos = new Map(); // in memory when there is no directory (tests)
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  newId() { return crypto.randomBytes(9).toString('base64url'); }
  get settings() { return this.data.settings; }

  // audit trail of what people and the robot decided
  record(entry) {
    this.data.log.unshift({ at: new Date().toISOString(), ...entry });
    this.data.log.length = Math.min(this.data.log.length, 2000);
  }

  putLogo(id, logo) {
    if (!this.dir) { this.logos.set(id, logo); return; }
    const d = path.join(this.dir, 'logos');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${id}.${logo.ext}`), logo.data, { mode: 0o644 });
  }
  getLogo(id) {
    if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return null;
    if (!this.dir) return this.logos.get(id) || null;
    for (const [ext, type] of [['png', 'image/png'], ['jpg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif']]) {
      const f = path.join(this.dir, 'logos', `${id}.${ext}`);
      if (fs.existsSync(f)) return { type, data: fs.readFileSync(f) };
    }
    return null;
  }
}
