import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { LeaseStore, ViewLeaseRecord } from './types.js';

class KeyMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(
      () => current,
      () => current,
    );
    this.chains.set(key, chained);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.chains.get(key) === chained) {
        this.chains.delete(key);
      }
    }
  }
}

export class MemoryLeaseStore implements LeaseStore {
  private readonly records = new Map<string, ViewLeaseRecord>();
  private readonly mutex = new KeyMutex();

  async withViewLock<T>(viewId: string, work: () => Promise<T>): Promise<T> {
    return this.mutex.run(viewId, work);
  }

  async get(viewId: string): Promise<ViewLeaseRecord | null> {
    const rec = this.records.get(viewId);
    return rec ? structuredClone(rec) : null;
  }

  async upsert(record: ViewLeaseRecord): Promise<void> {
    this.records.set(record.viewId, structuredClone(record));
  }

  async release(viewId: string, identityHash: string, lease: string): Promise<boolean> {
    return this.mutex.run(viewId, async () => {
      const rec = this.records.get(viewId);
      if (!rec || rec.identityHash !== identityHash || rec.lease !== lease) return false;
      rec.released = true;
      rec.updatedAt = new Date().toISOString();
      return true;
    });
  }

  async listExpired(cutoffIso: string, limit: number): Promise<ViewLeaseRecord[]> {
    const cutoff = Date.parse(cutoffIso);
    const out: ViewLeaseRecord[] = [];
    for (const rec of this.records.values()) {
      if (Date.parse(rec.expiresAt) < cutoff) {
        out.push(structuredClone(rec));
      }
    }
    out.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    return out.slice(0, limit);
  }

  async deleteMany(viewIds: readonly string[]): Promise<void> {
    for (const id of viewIds) {
      this.records.delete(id);
    }
  }
}

/**
 * Durable local-disk LeaseStore persisting each lease atomically as JSON under `<storeDir>/<viewId>.json`.
 * Survives host process restarts with zero external database dependencies.
 */
export class FileLeaseStore implements LeaseStore {
  private readonly storeDir: string;
  private readonly mutex = new KeyMutex();

  constructor(storeDir: string) {
    this.storeDir = path.resolve(storeDir);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.storeDir, { recursive: true, mode: 0o700 });
  }

  private recordPath(viewId: string): string {
    return path.join(this.storeDir, `${viewId}.json`);
  }

  async withViewLock<T>(viewId: string, work: () => Promise<T>): Promise<T> {
    return this.mutex.run(viewId, work);
  }

  async get(viewId: string): Promise<ViewLeaseRecord | null> {
    const file = this.recordPath(viewId);
    try {
      const raw = await fs.readFile(file, 'utf8');
      return JSON.parse(raw) as ViewLeaseRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async upsert(record: ViewLeaseRecord): Promise<void> {
    await this.ensureDir();
    const target = this.recordPath(record.viewId);
    const tmp = path.join(this.storeDir, `.lease-tmp-${randomUUID()}`);
    const fh = await fs.open(
      tmp,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await fh.writeFile(JSON.stringify(record, null, 2), 'utf8');
      await fh.sync();
    } catch (error) {
      await fh.close().catch(() => undefined);
      await fs.unlink(tmp).catch(() => undefined);
      throw error;
    }
    await fh.close();
    await fs.rename(tmp, target);
  }

  async release(viewId: string, identityHash: string, lease: string): Promise<boolean> {
    return this.mutex.run(viewId, async () => {
      const existing = await this.get(viewId);
      if (!existing || existing.identityHash !== identityHash || existing.lease !== lease) {
        return false;
      }
      if (!existing.released) {
        existing.released = true;
        existing.updatedAt = new Date().toISOString();
        await this.upsert(existing);
      }
      return true;
    });
  }

  async listExpired(cutoffIso: string, limit: number): Promise<ViewLeaseRecord[]> {
    await this.ensureDir();
    const cutoff = Date.parse(cutoffIso);
    const names = await fs.readdir(this.storeDir).catch(() => []);
    const expired: ViewLeaseRecord[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.storeDir, name), 'utf8');
        const rec = JSON.parse(raw) as ViewLeaseRecord;
        if (Date.parse(rec.expiresAt) < cutoff) {
          expired.push(rec);
        }
      } catch {
        // Skip corrupt/in-flight lease file.
      }
    }
    expired.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    return expired.slice(0, limit);
  }

  async deleteMany(viewIds: readonly string[]): Promise<void> {
    await Promise.all(
      viewIds.map((id) => fs.unlink(this.recordPath(id)).catch(() => undefined)),
    );
  }
}
