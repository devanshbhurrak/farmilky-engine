import type { CacheAdapter } from './types.js';
import { logger } from '../utils/logger.js';

const DEFAULT_TIMEOUT_MS = 400;

/**
 * Upstash Redis REST adapter for Cloudflare Workers (zero external deps).
 * All operations fail open on network/timeout/parse errors so Redis
 * unavailability never interrupts core business operations.
 */
export class UpstashRestAdapter implements CacheAdapter {
  private readonly url: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(url: string, token: string, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  private async command<T = unknown>(args: unknown[]): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
        signal: controller.signal,
      });
      if (!res.ok) {
        logger.warn({ status: res.status, cmd: args[0] }, 'Upstash REST command failed');
        return null;
      }
      const data = (await res.json()) as { result?: T; error?: string };
      if (data.error) {
        logger.warn({ error: data.error, cmd: args[0] }, 'Upstash REST returned error');
        return null;
      }
      return (data.result ?? null) as T | null;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), cmd: args[0] }, 'Upstash REST request error');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.command<string>(['GET', key]);
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'string') return raw as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    await this.command(['SET', key, JSON.stringify(value), 'EX', ttl]);
  }

  async del(key: string): Promise<void> {
    await this.command(['DEL', key]);
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.command<number>(['EXISTS', key]);
    return res === 1;
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    const val = await this.command<number>(['INCR', key]);
    if (val === null) return 1;
    if (val === 1) {
      await this.command(['EXPIRE', key, Math.max(1, Math.floor(ttlSeconds))]);
    }
    return val;
  }

  async setIfAbsent(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const res = await this.command<string>(['SET', key, JSON.stringify(value), 'EX', ttl, 'NX']);
    return res === 'OK';
  }
}
