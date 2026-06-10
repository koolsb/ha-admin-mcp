/**
 * ensureBackup() gating logic.
 *
 * Each test resets the module registry and dynamically imports backup.ts so the
 * in-memory lastBackupAt state starts fresh. Only Date is faked (setTimeout
 * stays real; BACKUP_SETTLE_MS=0 in tests/setup.ts makes the settle a no-op).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client.js')>();
  return { ...actual, haGet: vi.fn(), haPost: vi.fn(), haDelete: vi.fn() };
});

const T0 = new Date('2026-06-10T08:00:00.000Z');
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

async function freshModules() {
  // Re-evaluate backup.ts so its in-memory lastBackupAt starts fresh. The
  // mocked client module is cached across resets, so clear its call history.
  vi.resetModules();
  const client = await import('../src/client.js');
  const haPost = vi.mocked(client.haPost);
  haPost.mockReset();
  const backup = await import('../src/backup.js');
  return { haPost, ...backup };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ensureBackup', () => {
  it('triggers a backup on the first mutation', async () => {
    const { ensureBackup, haPost } = await freshModules();
    haPost.mockResolvedValue([]);

    const status = await ensureBackup();

    expect(haPost).toHaveBeenCalledTimes(1);
    expect(haPost).toHaveBeenCalledWith('/api/services/backup/create', {});
    expect(status.backupTriggered).toBe(true);
    expect(status.lastBackupAt).toBe(T0.toISOString());
  });

  it('does not trigger again within the 6-hour window', async () => {
    const { ensureBackup, haPost } = await freshModules();
    haPost.mockResolvedValue([]);

    await ensureBackup();
    vi.setSystemTime(new Date(T0.getTime() + SIX_HOURS_MS - 1));
    const status = await ensureBackup();

    expect(haPost).toHaveBeenCalledTimes(1);
    expect(status.backupTriggered).toBe(false);
    expect(status.lastBackupAt).toBe(T0.toISOString());
  });

  it('triggers again once the window has elapsed', async () => {
    const { ensureBackup, haPost } = await freshModules();
    haPost.mockResolvedValue([]);

    await ensureBackup();
    vi.setSystemTime(new Date(T0.getTime() + SIX_HOURS_MS));
    const status = await ensureBackup();

    expect(haPost).toHaveBeenCalledTimes(2);
    expect(status.backupTriggered).toBe(true);
  });

  it('never throws when the backup call fails (mutation proceeds)', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ensureBackup, haPost } = await freshModules();
    haPost.mockRejectedValue(new Error('backup integration not loaded'));

    const status = await ensureBackup();

    expect(status.backupTriggered).toBe(false);
    expect(status.lastBackupAt).toBeNull();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('retries on the next mutation after a failed backup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ensureBackup, haPost } = await freshModules();
    haPost.mockRejectedValueOnce(new Error('temporarily unavailable'));
    haPost.mockResolvedValueOnce([]);

    const first = await ensureBackup();
    const second = await ensureBackup();

    expect(first.backupTriggered).toBe(false);
    expect(second.backupTriggered).toBe(true);
    expect(haPost).toHaveBeenCalledTimes(2);
  });

  it('treats an explicit ha_create_backup (recordBackup) as satisfying the window', async () => {
    const { ensureBackup, recordBackup, haPost } = await freshModules();
    haPost.mockResolvedValue([]);

    recordBackup();
    const status = await ensureBackup();

    expect(haPost).not.toHaveBeenCalled();
    expect(status.backupTriggered).toBe(false);
    expect(status.lastBackupAt).toBe(T0.toISOString());
  });
});
