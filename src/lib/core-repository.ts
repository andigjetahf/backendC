import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { db, redis } from './clients.js';
import { AppError } from './errors.js';
import type { NotificationCategory } from './notifications.js';

// Celesi i perbashket ne Redis DB 0 i perdorur nga clubC per cilesimet dinamike
const CLUBC_SETTINGS_CACHE_KEY = 'clubc:settings:public';

export type SettingRow = {
  key: string;
  value: unknown;
  description: string;
  is_public: boolean;
  updated_by: string | null;
  updated_at: string;
};

export type NotificationRow = {
  id: string;
  recipient_user_id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  channel_email_sent: boolean;
  is_read: boolean;
  read_at: string | null;
  created_at: string;
};

export type AuditLogRow = {
  id: string;
  actor_id: string | null;
  service: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type BackupRunRow = {
  id: string;
  target: string;
  status: string;
  size_bytes: string;
  artifact_ref: string;
  checksum: string | null;
  started_at: string;
  finished_at: string;
  created_at: string;
};

export type BackgroundJobLogRow = {
  id: string;
  job_type: string;
  queue_job_id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
};

const SETTING_VALIDATORS: Record<string, z.ZodTypeAny> = {
  max_clubs_per_student: z.number().int().min(1).max(20),
  // Fallback global per projektet aktive per nxenes brenda nje departamenti (Perditesimi #43)
  max_projects_per_student: z.number().int().min(1).max(20),
  max_upload_size_mb: z.number().int().min(1).max(1024),
  allowed_upload_extensions: z
    .array(z.string().min(1).max(16).regex(/^[a-z0-9]+$/))
    .min(1)
    .max(50),
  default_project_team_min: z.number().int().min(1).max(5),
  // Kufizuar 2-5 si fallback global; departamentet mund te caktojne 1..6 ne club.departments
  default_project_team_max: z.number().int().min(2).max(5),
  presigned_put_ttl_seconds: z.number().int().min(60).max(3600),
  presigned_get_ttl_seconds: z.number().int().min(30).max(3600),
  default_academic_year_code: z.string().min(4).max(32),
  smtp_enabled: z.boolean(),
};

export async function listSettings(includePrivate: boolean): Promise<SettingRow[]> {
  const { rows } = includePrivate
    ? await db.query<SettingRow>(
        `SELECT key, value, description, is_public, updated_by, updated_at
         FROM core.system_settings
         ORDER BY key ASC`,
      )
    : await db.query<SettingRow>(
        `SELECT key, value, description, is_public, updated_by, updated_at
         FROM core.system_settings
         WHERE is_public = TRUE
         ORDER BY key ASC`,
      );
  return rows;
}

/**
 * Invalidon (fshin) cache-in e cilesimeve dinamike te clubC ne Redis DB 0
 * sa here perditesohet nje cilesim ne core.system_settings.
 * Veprimi eshte jo-bllokues: deshtimi tranzient ne Redis vetem logohet.
 */
export async function invalidateClubSettingsCache(log?: FastifyBaseLogger): Promise<void> {
  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    await redis.del(CLUBC_SETTINGS_CACHE_KEY);
  } catch (err) {
    log?.warn(
      { err, key: CLUBC_SETTINGS_CACHE_KEY },
      'Failed to invalidate clubc:settings:public cache in Redis DB 0 (non-blocking).',
    );
  }
}

/**
 * Lexon nje cilesim boolean nga core.system_settings me fallback te sigurt
 * (p.sh. ne env.SMTP_ENABLED) nese celesi mungon, ka tip te pavlefshem ose DB deshton.
 */
export async function getSettingBoolean(
  key: string,
  fallback: boolean,
  log?: FastifyBaseLogger,
): Promise<boolean> {
  try {
    const { rows } = await db.query<{ value: unknown }>(
      `SELECT value FROM core.system_settings WHERE key = $1 LIMIT 1`,
      [key],
    );
    if (rows.length > 0 && typeof rows[0].value === 'boolean') {
      return rows[0].value;
    }
    return fallback;
  } catch (err) {
    log?.warn(
      { err, key },
      'Failed to read boolean setting from core.system_settings; falling back to env default.',
    );
    return fallback;
  }
}

export async function updateSetting(
  key: string,
  value: unknown,
  actorId: string,
  log?: FastifyBaseLogger,
): Promise<SettingRow> {
  const validator = SETTING_VALIDATORS[key];
  if (validator) {
    const parsed = validator.safeParse(value);
    if (!parsed.success) {
      throw new AppError(400, 'INVALID_SETTING_VALUE', `Invalid value for setting '${key}'.`, parsed.error.flatten());
    }
    value = parsed.data;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query<SettingRow>(
      `SELECT key, value, description, is_public, updated_by, updated_at
       FROM core.system_settings
       WHERE key = $1
       FOR UPDATE`,
      [key],
    );

    if (existingRes.rows.length === 0) {
      throw new AppError(404, 'SETTING_NOT_FOUND', `Setting '${key}' does not exist.`);
    }

    // Kontroll i kryqezuar per kufijte e ekipit
    if (key === 'default_project_team_min' || key === 'default_project_team_max') {
      const otherKey =
        key === 'default_project_team_min' ? 'default_project_team_max' : 'default_project_team_min';
      const otherRes = await client.query<{ value: number }>(
        `SELECT value FROM core.system_settings WHERE key = $1`,
        [otherKey],
      );
      if (otherRes.rows.length > 0) {
        const minVal = key === 'default_project_team_min' ? Number(value) : Number(otherRes.rows[0].value);
        const maxVal = key === 'default_project_team_max' ? Number(value) : Number(otherRes.rows[0].value);
        if (minVal > maxVal) {
          throw new AppError(400, 'INVALID_TEAM_BOUNDS', 'default_project_team_min cannot exceed default_project_team_max.');
        }
      }
    }

    const oldVal = existingRes.rows[0].value;
    const updatedRes = await client.query<SettingRow>(
      `UPDATE core.system_settings
       SET value = $2::jsonb, updated_by = $3
       WHERE key = $1
       RETURNING key, value, description, is_public, updated_by, updated_at`,
      [key, JSON.stringify(value), actorId],
    );

    await client.query(
      `INSERT INTO core.global_audit_logs
         (actor_id, service, action, resource_type, resource_id, metadata)
       VALUES ($1, 'backendC', 'setting.updated', 'system_setting', $2, $3::jsonb)`,
      [
        actorId,
        key,
        JSON.stringify({ old_value: oldVal, new_value: value }),
      ],
    );

    await client.query('COMMIT');
    // Pastro cache-in e cilesimeve ne Redis DB 0 qe clubC te marre vleren e re menjehere
    await invalidateClubSettingsCache(log);
    return updatedRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listUserNotifications(input: {
  userId: string;
  page: number;
  limit: number;
  unreadOnly?: boolean;
  cursor?: string;
}): Promise<{
  items: NotificationRow[];
  total: number;
  unread_count: number;
  next_cursor: string | null;
}> {
  const params: unknown[] = [input.userId];
  const conditions: string[] = ['recipient_user_id = $1'];

  if (input.unreadOnly) {
    conditions.push('is_read = FALSE');
  }
  if (input.cursor) {
    params.push(input.cursor);
    conditions.push(`created_at < $${params.length}::timestamptz`);
  }

  const whereClause = conditions.join(' AND ');
  const offset = input.cursor ? 0 : (input.page - 1) * input.limit;

  const countWhere = input.unreadOnly
    ? 'recipient_user_id = $1 AND is_read = FALSE'
    : 'recipient_user_id = $1';

  const [itemsRes, totalRes, unreadRes] = await Promise.all([
    db.query<NotificationRow>(
      `SELECT id, recipient_user_id, category, title, body, payload,
              channel_email_sent, is_read, read_at, created_at
       FROM core.notifications
       WHERE ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, input.limit, offset],
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.notifications WHERE ${countWhere}`,
      [input.userId],
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.notifications WHERE recipient_user_id = $1 AND is_read = FALSE`,
      [input.userId],
    ),
  ]);

  const items = itemsRes.rows;
  const nextCursor =
    items.length === input.limit ? new Date(items[items.length - 1].created_at).toISOString() : null;

  return {
    items,
    total: Number(totalRes.rows[0].count),
    unread_count: Number(unreadRes.rows[0].count),
    next_cursor: nextCursor,
  };
}

export async function markNotificationRead(userId: string, notificationId: string): Promise<NotificationRow | null> {
  const { rows } = await db.query<NotificationRow>(
    `UPDATE core.notifications
     SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
     WHERE id = $1 AND recipient_user_id = $2
     RETURNING id, recipient_user_id, category, title, body, payload,
               channel_email_sent, is_read, read_at, created_at`,
    [notificationId, userId],
  );
  return rows[0] ?? null;
}

export async function markAllNotificationsRead(userId: string): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE core.notifications
     SET is_read = TRUE, read_at = NOW()
     WHERE recipient_user_id = $1 AND is_read = FALSE`,
    [userId],
  );
  return rowCount ?? 0;
}

/**
 * Fshin nje njoftim te vetem qe i perket perdoruesit aktual.
 */
export async function deleteNotification(userId: string, notificationId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM core.notifications
     WHERE id = $1 AND recipient_user_id = $2`,
    [notificationId, userId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Fshin njoftimet e perdoruesit (kur readOnly=true, vetem ato qe jane lexuar).
 */
export async function deleteUserNotifications(userId: string, readOnly: boolean): Promise<number> {
  const query = readOnly
    ? `DELETE FROM core.notifications WHERE recipient_user_id = $1 AND is_read = TRUE`
    : `DELETE FROM core.notifications WHERE recipient_user_id = $1`;
  const { rowCount } = await db.query(query, [userId]);
  return rowCount ?? 0;
}

export async function insertAuditLog(input: {
  actorId?: string | null;
  service: 'backendC' | 'clubC' | 'authC' | 'routeC' | 'backupC' | 'worker';
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<AuditLogRow> {
  const { rows } = await db.query<AuditLogRow>(
    `INSERT INTO core.global_audit_logs
       (actor_id, service, action, resource_type, resource_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING id, actor_id, service, action, resource_type, resource_id, metadata, created_at`,
    [
      input.actorId ?? null,
      input.service,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  return rows[0];
}

export async function listAuditLogs(input: {
  page: number;
  limit: number;
  service?: string;
  action?: string;
  actorId?: string;
  from?: string;
  to?: string;
}): Promise<{ items: AuditLogRow[]; total: number }> {
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (input.service) {
    params.push(input.service);
    conditions.push(`service = $${params.length}`);
  }
  if (input.action) {
    params.push(input.action);
    conditions.push(`action = $${params.length}`);
  }
  if (input.actorId) {
    params.push(input.actorId);
    conditions.push(`actor_id = $${params.length}::uuid`);
  }
  if (input.from) {
    params.push(input.from);
    conditions.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (input.to) {
    params.push(input.to);
    conditions.push(`created_at <= $${params.length}::timestamptz`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const offset = (input.page - 1) * input.limit;

  const [itemsRes, totalRes] = await Promise.all([
    db.query<AuditLogRow>(
      `SELECT id, actor_id, service, action, resource_type, resource_id, metadata, created_at
       FROM core.global_audit_logs
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, input.limit, offset],
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.global_audit_logs ${whereClause}`,
      params,
    ),
  ]);

  return {
    items: itemsRes.rows,
    total: Number(totalRes.rows[0].count),
  };
}

export async function listBackupRuns(input: {
  page: number;
  limit: number;
  target?: string;
}): Promise<{ items: BackupRunRow[]; total: number }> {
  const params: unknown[] = [];
  const whereClause = input.target
    ? (() => {
        params.push(input.target);
        return `WHERE target = $${params.length}`;
      })()
    : '';
  const offset = (input.page - 1) * input.limit;

  const [itemsRes, totalRes] = await Promise.all([
    db.query<BackupRunRow>(
      `SELECT id, target, status, size_bytes::text AS size_bytes, artifact_ref, checksum, started_at, finished_at, created_at
       FROM core.backup_runs
       ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, input.limit, offset],
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.backup_runs ${whereClause}`,
      params,
    ),
  ]);

  return {
    items: itemsRes.rows,
    total: Number(totalRes.rows[0].count),
  };
}

export async function insertBackupRun(input: {
  target: 'postgres' | 'minio' | 'configs' | 'rotation' | 'init';
  status: 'ok' | 'failed';
  sizeBytes: number;
  artifactRef: string;
  checksum: string;
  startedAt: string;
  finishedAt: string;
}): Promise<BackupRunRow> {
  // Konverto checksum bosh "" ne NULL para INSERT ne kolonen CHAR(64)
  const normalizedChecksum = input.checksum.trim() === '' ? null : input.checksum.trim();

  const { rows } = await db.query<BackupRunRow>(
    `INSERT INTO core.backup_runs
       (target, status, size_bytes, artifact_ref, checksum, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)
     RETURNING id, target, status, size_bytes::text AS size_bytes, artifact_ref, checksum, started_at, finished_at, created_at`,
    [
      input.target,
      input.status,
      input.sizeBytes,
      input.artifactRef,
      normalizedChecksum,
      input.startedAt,
      input.finishedAt,
    ],
  );
  return rows[0];
}

/**
 * Regjistron nje ekzekutim te detyrave ne sfond (p.sh. nga worker-i BullMQ i clubC)
 * ne tabelen core.background_jobs_log per monitorim dhe auditim.
 */
export async function insertBackgroundJobLog(input: {
  jobType: string;
  queueJobId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  errorMessage?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}): Promise<BackgroundJobLogRow> {
  const { rows } = await db.query<BackgroundJobLogRow>(
    `INSERT INTO core.background_jobs_log
       (job_type, queue_job_id, status, error_message, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
     RETURNING id, job_type, queue_job_id, status, error_message, started_at, finished_at, created_at`,
    [
      input.jobType.slice(0, 64),
      input.queueJobId.slice(0, 128),
      input.status,
      input.errorMessage ?? null,
      input.startedAt ?? null,
      input.finishedAt ?? null,
    ],
  );
  return rows[0];
}

export async function getCoreOverviewStats(): Promise<{
  audit_events_last_24h: number;
  notifications_sent_last_24h: number;
  last_backup_at: string | null;
  failed_backups_last_7d: number;
}> {
  const [auditRes, notifRes, backupRes, failedRes] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.global_audit_logs WHERE created_at >= NOW() - INTERVAL '24 hours'`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.notifications WHERE created_at >= NOW() - INTERVAL '24 hours'`,
    ),
    db.query<{ finished_at: string | null }>(
      `SELECT MAX(finished_at) AS finished_at FROM core.backup_runs WHERE status = 'ok'`,
    ),
    db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM core.backup_runs WHERE status = 'failed' AND created_at >= NOW() - INTERVAL '7 days'`,
    ),
  ]);

  return {
    audit_events_last_24h: Number(auditRes.rows[0].count),
    notifications_sent_last_24h: Number(notifRes.rows[0].count),
    last_backup_at: backupRes.rows[0].finished_at
      ? new Date(backupRes.rows[0].finished_at).toISOString()
      : null,
    failed_backups_last_7d: Number(failedRes.rows[0].count),
  };
}
