import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  deleteNotification,
  deleteUserNotifications,
  getCoreOverviewStats,
  insertAuditLog,
  insertBackgroundJobLog,
  insertBackupRun,
  listAuditLogs,
  listBackupRuns,
  listSettings,
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  updateSetting,
} from '../lib/core-repository.js';
import { AppError } from '../lib/errors.js';
import { fetchClubStats, fetchUsersBatch } from '../lib/internal-clients.js';
import { dispatchNotifications } from '../lib/notifications.js';
import { verifyInternalServiceToken } from '../plugins/internal-auth.js';
import { authenticateRequest, requireRbac } from '../plugins/jwt-auth.js';
import { ErrorEnvelopeSchema, PaginationQuerySchema } from '../schemas/common.js';

const NotificationDispatchSchema = z.object({
  recipient_user_ids: z.array(z.string().uuid()).min(1).max(500),
  category: z.enum([
    'enrollment',
    'submission',
    'evaluation',
    'material',
    'system',
    'club_approval',
    'club_report',
    'level_progression',
    'purchase_order',
    'equipment_reservation',
    'catalog_match',
    'project_gate',
    'commission_evaluation',
  ]),
  title: z.string().min(1).max(255),
  body: z.string().min(1),
  payload: z.record(z.unknown()).optional(),
});

const InternalAuditLogSchema = z.object({
  actor_id: z.string().uuid().nullable().optional(),
  service: z.enum(['backendC', 'clubC', 'authC', 'routeC', 'backupC', 'worker']),
  action: z.string().min(1).max(96),
  resource_type: z.string().min(1).max(64),
  resource_id: z.string().max(128).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});

// Skema per gjurmimin e detyrave ne sfond (core.background_jobs_log)
const BackgroundJobLogSchema = z.object({
  job_type: z.string().min(1).max(64),
  queue_job_id: z.string().min(1).max(128),
  status: z.enum(['queued', 'running', 'completed', 'failed']),
  error_message: z.string().nullable().optional(),
  started_at: z.string().datetime().nullable().optional(),
  finished_at: z.string().datetime().nullable().optional(),
});

const BackupReportSchema = z.object({
  target: z.enum(['postgres', 'minio', 'configs', 'rotation', 'init']),
  status: z.enum(['ok', 'failed']),
  size_bytes: z.number().int().min(0),
  artifact_ref: z.string(),
  checksum: z.string().length(64).or(z.literal('')),
  started_at: z.string().datetime(),
  finished_at: z.string().datetime(),
});

function getAdminAlertUserIds(): string[] {
  return env.ADMIN_ALERT_USER_IDS.split(',')
    .map((id) => id.trim())
    .filter((id) => z.string().uuid().safeParse(id).success);
}

export async function coreRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  // --- System Settings ---
  r.get(
    '/api/v1/core/settings',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Settings'],
        summary: 'List system settings (public subset for non-admin users)',
      },
    },
    async (req) => {
      const isAdmin = req.user!.schoolRole === 'Admin';
      const rows = await listSettings(isAdmin);
      return {
        settings: rows.map((row) => ({
          ...row,
          updated_at: new Date(row.updated_at).toISOString(),
        })),
        scope: isAdmin ? 'all' : 'public',
      };
    },
  );

  r.patch(
    '/api/v1/core/settings/:key',
    {
      preHandler: [authenticateRequest, requireRbac('system.configure', 'system')],
      schema: {
        tags: ['Settings'],
        summary: 'Update a system setting by key (Admin only)',
        params: z.object({ key: z.string().min(1).max(96) }),
        body: z.object({ value: z.unknown() }),
        response: {
          200: z.object({
            setting: z.object({
              key: z.string(),
              value: z.unknown(),
              description: z.string(),
              is_public: z.boolean(),
              updated_by: z.string().nullable(),
              updated_at: z.string(),
            }),
          }),
          400: ErrorEnvelopeSchema,
          403: ErrorEnvelopeSchema,
          404: ErrorEnvelopeSchema,
        },
      },
    },
    async (req) => {
      // Kalo req.log qe updateSetting te logoje cdo deshtim tranzient gjate invalidimit Redis
      const updated = await updateSetting(req.params.key, req.body.value, req.user!.id, req.log);
      return {
        setting: {
          ...updated,
          updated_at: new Date(updated.updated_at).toISOString(),
        },
      };
    },
  );

  // --- In-App Notifications ---
  r.get(
    '/api/v1/core/notifications',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Notifications'],
        summary: 'List current user notifications with unread count and cursor/page pagination',
        querystring: PaginationQuerySchema.extend({
          unread_only: z
            .union([z.boolean(), z.enum(['true', 'false'])])
            .optional()
            .transform((v) => v === true || v === 'true'),
          cursor: z.string().datetime().optional(),
        }),
      },
    },
    async (req) => {
      const data = await listUserNotifications({
        userId: req.user!.id,
        page: req.query.page,
        limit: req.query.limit,
        unreadOnly: req.query.unread_only,
        cursor: req.query.cursor,
      });

      return {
        items: data.items.map((n) => ({
          ...n,
          read_at: n.read_at ? new Date(n.read_at).toISOString() : null,
          created_at: new Date(n.created_at).toISOString(),
        })),
        total: data.total,
        unread_count: data.unread_count,
        page: req.query.page,
        limit: req.query.limit,
        next_cursor: data.next_cursor,
      };
    },
  );

  r.patch(
    '/api/v1/core/notifications/:id/read',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark one notification belonging to current user as read',
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({
            notification: z.object({
              id: z.string().uuid(),
              recipient_user_id: z.string().uuid(),
              category: z.enum([
    'enrollment',
    'submission',
    'evaluation',
    'material',
    'system',
    'club_approval',
    'club_report',
    'level_progression',
    'purchase_order',
    'equipment_reservation',
    'catalog_match',
    'project_gate',
    'commission_evaluation',
  ]),
              title: z.string(),
              body: z.string(),
              payload: z.record(z.unknown()),
              channel_email_sent: z.boolean(),
              is_read: z.boolean(),
              read_at: z.string().nullable(),
              created_at: z.string(),
            }),
          }),
          404: ErrorEnvelopeSchema,
        },
      },
    },
    async (req) => {
      const updated = await markNotificationRead(req.user!.id, req.params.id);
      if (!updated) {
        throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
      }
      return {
        notification: {
          ...updated,
          read_at: updated.read_at ? new Date(updated.read_at).toISOString() : null,
          created_at: new Date(updated.created_at).toISOString(),
        },
      };
    },
  );

  r.post(
    '/api/v1/core/notifications/read-all',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark all current user notifications as read',
      },
    },
    async (req) => {
      const updatedCount = await markAllNotificationsRead(req.user!.id);
      return { ok: true, updated_count: updatedCount };
    },
  );

  // --- Fshirje e nje njoftimi te vetem te perdoruesit aktual ---
  r.delete(
    '/api/v1/core/notifications/:id',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Notifications'],
        summary: 'Delete one notification belonging to current user',
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ ok: z.literal(true) }),
          404: ErrorEnvelopeSchema,
        },
      },
    },
    async (req) => {
      const deleted = await deleteNotification(req.user!.id, req.params.id);
      if (!deleted) {
        throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
      }
      return { ok: true as const };
    },
  );

  // --- Fshirje masive e njoftimeve (p.sh. ?read_only=true per 'Fshi te lexuarat') ---
  r.delete(
    '/api/v1/core/notifications',
    {
      preHandler: [authenticateRequest],
      schema: {
        tags: ['Notifications'],
        summary: 'Delete notifications for current user (optionally read_only=true)',
        querystring: z.object({
          read_only: z
            .union([z.boolean(), z.enum(['true', 'false'])])
            .optional()
            .transform((v) => v === true || v === 'true'),
        }),
      },
    },
    async (req) => {
      const deletedCount = await deleteUserNotifications(req.user!.id, Boolean(req.query.read_only));
      return { ok: true, deleted_count: deletedCount };
    },
  );

  // --- School Reports (Admin & Drejtoria via routeC report.read) ---
  r.get(
    '/api/v1/core/reports/overview',
    {
      preHandler: [authenticateRequest, requireRbac('report.read', 'report')],
      schema: {
        tags: ['Reports'],
        summary: 'Platform overview statistics (graceful degradation if clubC is offline)',
      },
    },
    async (req) => {
      const [coreStats, clubRes] = await Promise.all([
        getCoreOverviewStats(),
        fetchClubStats<Record<string, unknown>>('/internal/stats/overview', req.log),
      ]);

      return {
        source_status: clubRes.available ? 'ok' : 'club_service_unavailable',
        platform: coreStats,
        clubs_summary: clubRes.data,
      };
    },
  );

  r.get(
    '/api/v1/core/reports/clubs',
    {
      preHandler: [authenticateRequest, requireRbac('report.read', 'report')],
      schema: {
        tags: ['Reports'],
        summary: 'Club participation, capacity, and submission report',
        querystring: z.object({ academic_year_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const qs = req.query.academic_year_id
        ? `?academic_year_id=${encodeURIComponent(req.query.academic_year_id)}`
        : '';
      const clubRes = await fetchClubStats<{
        clubs?: Array<Record<string, unknown> & { created_by?: string }>;
      }>(`/internal/stats/clubs${qs}`, req.log);

      if (!clubRes.available || !clubRes.data) {
        return {
          source_status: 'club_service_unavailable',
          clubs: [],
        };
      }

      const rawClubs = clubRes.data.clubs ?? [];
      const ownerIds = rawClubs
        .map((c) => c.created_by)
        .filter((id): id is string => typeof id === 'string');
      const owners = await fetchUsersBatch(ownerIds, req.log);

      return {
        source_status: 'ok',
        clubs: rawClubs.map((club) => ({
          ...club,
          owner: club.created_by ? (owners.get(club.created_by) ?? null) : null,
        })),
      };
    },
  );

  r.get(
    '/api/v1/core/reports/academic-years/:yearId',
    {
      preHandler: [authenticateRequest, requireRbac('report.read', 'report')],
      schema: {
        tags: ['Reports'],
        summary: 'Historical/comparative summary report for an academic year',
        params: z.object({ yearId: z.string().uuid() }),
      },
    },
    async (req) => {
      const clubRes = await fetchClubStats<Record<string, unknown>>(
        `/internal/stats/academic-years/${encodeURIComponent(req.params.yearId)}`,
        req.log,
      );

      return {
        source_status: clubRes.available ? 'ok' : 'club_service_unavailable',
        academic_year_id: req.params.yearId,
        report: clubRes.data,
      };
    },
  );

  // --- Audit Logs (Admin & Drejtoria via routeC audit.read) ---
  r.get(
    '/api/v1/core/audit-logs',
    {
      preHandler: [authenticateRequest, requireRbac('audit.read', 'system')],
      schema: {
        tags: ['Audit'],
        summary: 'Query global audit logs enriched with actor profiles from authC',
        querystring: PaginationQuerySchema.extend({
          service: z.string().optional(),
          action: z.string().optional(),
          actor_id: z.string().uuid().optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
        }),
      },
    },
    async (req) => {
      const result = await listAuditLogs({
        page: req.query.page,
        limit: req.query.limit,
        service: req.query.service,
        action: req.query.action,
        actorId: req.query.actor_id,
        from: req.query.from,
        to: req.query.to,
      });

      const actorIds = result.items
        .map((item) => item.actor_id)
        .filter((id): id is string => Boolean(id));
      const actors = await fetchUsersBatch(actorIds, req.log);

      return {
        items: result.items.map((item) => ({
          ...item,
          created_at: new Date(item.created_at).toISOString(),
          actor: item.actor_id ? (actors.get(item.actor_id) ?? null) : null,
        })),
        total: result.total,
        page: req.query.page,
        limit: req.query.limit,
      };
    },
  );

  // --- Backup Runs (Admin only via routeC backup.read) ---
  r.get(
    '/api/v1/core/backups',
    {
      preHandler: [authenticateRequest, requireRbac('backup.read', 'system')],
      schema: {
        tags: ['Backups'],
        summary: 'List backup runs reported by backupC',
        querystring: PaginationQuerySchema.extend({
          target: z.enum(['postgres', 'minio', 'configs', 'rotation', 'init']).optional(),
        }),
      },
    },
    async (req) => {
      const result = await listBackupRuns({
        page: req.query.page,
        limit: req.query.limit,
        target: req.query.target,
      });

      return {
        items: result.items.map((row) => ({
          ...row,
          size_bytes: Number(row.size_bytes),
          started_at: new Date(row.started_at).toISOString(),
          finished_at: new Date(row.finished_at).toISOString(),
          created_at: new Date(row.created_at).toISOString(),
        })),
        total: result.total,
        page: req.query.page,
        limit: req.query.limit,
      };
    },
  );

  // --- Internal Endpoints (X-Internal-Service-Token) ---
  // Endpoint i brendshem per sherbimet (p.sh. clubC) qe te lexojne edhe cilesimet
  // operative jo-publike (presigned_put_ttl_seconds / presigned_get_ttl_seconds)
  // pa i ekspozuar ato te klientet e jashtem ne /api/v1/core/settings.
  r.get(
    '/internal/settings',
    {
      preHandler: [verifyInternalServiceToken],
      schema: {
        tags: ['Internal'],
        summary: 'Read all system settings for internal services (including non-public TTLs)',
      },
    },
    async () => {
      const rows = await listSettings(true);
      return {
        settings: rows.map((row) => ({
          ...row,
          updated_at: new Date(row.updated_at).toISOString(),
        })),
      };
    },
  );

  r.post(
    '/internal/notifications/dispatch',
    {
      preHandler: [verifyInternalServiceToken],
      schema: {
        tags: ['Internal'],
        summary: 'Dispatch notifications (in_app always + optional SMTP adapter)',
        body: NotificationDispatchSchema,
      },
    },
    async (req) =>
      dispatchNotifications(
        {
          recipientUserIds: req.body.recipient_user_ids,
          category: req.body.category,
          title: req.body.title,
          body: req.body.body,
          payload: req.body.payload,
        },
        req.log,
      ),
  );

  r.post(
    '/internal/audit-logs',
    {
      preHandler: [verifyInternalServiceToken],
      schema: {
        tags: ['Internal'],
        summary: 'Ingest global audit log event from platform services',
        body: InternalAuditLogSchema,
      },
    },
    async (req, reply) => {
      const row = await insertAuditLog({
        actorId: req.body.actor_id,
        service: req.body.service,
        action: req.body.action,
        resourceType: req.body.resource_type,
        resourceId: req.body.resource_id,
        metadata: req.body.metadata,
      });
      return reply.code(201).send({
        id: row.id,
        created_at: new Date(row.created_at).toISOString(),
      });
    },
  );

  // Endpoint i brendshem per regjistrimin e ekzekutimeve te worker-it ne core.background_jobs_log
  r.post(
    '/internal/jobs/log',
    {
      preHandler: [verifyInternalServiceToken],
      schema: {
        tags: ['Internal'],
        summary: 'Record background worker execution in core.background_jobs_log',
        body: BackgroundJobLogSchema,
      },
    },
    async (req, reply) => {
      const row = await insertBackgroundJobLog({
        jobType: req.body.job_type,
        queueJobId: req.body.queue_job_id,
        status: req.body.status,
        errorMessage: req.body.error_message,
        startedAt: req.body.started_at,
        finishedAt: req.body.finished_at,
      });

      return reply.code(201).send({
        job_log: {
          ...row,
          started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
          finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
          created_at: new Date(row.created_at).toISOString(),
        },
      });
    },
  );

  r.post(
    '/internal/backups/report',
    {
      preHandler: [verifyInternalServiceToken],
      schema: {
        tags: ['Internal'],
        summary: 'Record backup run status reported from backupC',
        body: BackupReportSchema,
      },
    },
    async (req, reply) => {
      const row = await insertBackupRun({
        target: req.body.target,
        status: req.body.status,
        sizeBytes: req.body.size_bytes,
        artifactRef: req.body.artifact_ref,
        checksum: req.body.checksum,
        startedAt: req.body.started_at,
        finishedAt: req.body.finished_at,
      });

      await insertAuditLog({
        actorId: null,
        service: 'backupC',
        action: row.status === 'ok' ? 'backup.completed' : 'backup.failed',
        resourceType: 'backup_run',
        resourceId: row.id,
        metadata: {
          target: row.target,
          status: row.status,
          size_bytes: Number(row.size_bytes),
          artifact_ref: row.artifact_ref,
        },
      });

      let alertedAdmins = 0;
      if (row.status === 'failed') {
        const adminIds = getAdminAlertUserIds();
        if (adminIds.length > 0) {
          const alertResult = await dispatchNotifications(
            {
              recipientUserIds: adminIds,
              category: 'system',
              title: `Backup i dështuar: ${row.target}`,
              body: `Procesi backupC raportoi dështim për target='${row.target}' (${new Date(row.finished_at).toISOString()}). Kontrolloni log-et e CT 149.`,
              payload: { backup_run_id: row.id, target: row.target, artifact_ref: row.artifact_ref },
            },
            req.log,
          );
          alertedAdmins = alertResult.in_app_saved;
        } else {
          req.log.warn(
            { target: row.target, backupRunId: row.id },
            'Backup failed, but ADMIN_ALERT_USER_IDS is empty; no admin notifications dispatched.',
          );
        }
      }

      return reply.code(201).send({
        backup_run: {
          ...row,
          size_bytes: Number(row.size_bytes),
          started_at: new Date(row.started_at).toISOString(),
          finished_at: new Date(row.finished_at).toISOString(),
          created_at: new Date(row.created_at).toISOString(),
        },
        alerted_admins: alertedAdmins,
      });
    },
  );
}
