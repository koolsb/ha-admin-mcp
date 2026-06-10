/**
 * Backup safety net for mutating tools.
 *
 * Before the FIRST mutation in any 6-hour window, trigger a Home Assistant
 * backup (POST /api/services/backup/create) and give it a moment to start.
 * Best effort: a failed backup is logged and reported but never blocks the
 * mutation itself. State is in-memory only — a restart simply means the next
 * mutation triggers a fresh backup, which errs on the safe side.
 */
import { haPost } from './client.js';

const BACKUP_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 hours
const BACKUP_SETTLE_MS = process.env.BACKUP_SETTLE_MS
  ? parseInt(process.env.BACKUP_SETTLE_MS, 10)
  : 2_000;

let lastBackupAt: number | null = null;

export interface BackupStatus {
  /** True when this call actually fired a backup. */
  backupTriggered: boolean;
  /** ISO timestamp of the most recent successful backup trigger, if any. */
  lastBackupAt: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Ensure a recent backup exists before a mutation. Triggers one if the last
 * successful trigger was more than 6 hours ago (or never). Never throws.
 */
export async function ensureBackup(): Promise<BackupStatus> {
  const now = Date.now();

  if (lastBackupAt !== null && now - lastBackupAt < BACKUP_WINDOW_MS) {
    return { backupTriggered: false, lastBackupAt: new Date(lastBackupAt).toISOString() };
  }

  try {
    await haPost('/api/services/backup/create', {});
    lastBackupAt = now;
    // Give HA a moment to kick off the backup before we mutate config.
    await sleep(BACKUP_SETTLE_MS);
    return { backupTriggered: true, lastBackupAt: new Date(now).toISOString() };
  } catch (err) {
    // Best effort — log and continue; do not block the mutation.
    console.error('[backup] Failed to trigger Home Assistant backup:', err);
    return {
      backupTriggered: false,
      lastBackupAt: lastBackupAt !== null ? new Date(lastBackupAt).toISOString() : null,
    };
  }
}

/**
 * Record that a backup was just triggered outside ensureBackup()
 * (used by the explicit ha_create_backup tool).
 */
export function recordBackup(): void {
  lastBackupAt = Date.now();
}
