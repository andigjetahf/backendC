import crypto from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';
import { db } from './clients.js';
import { getSettingBoolean } from './core-repository.js';
import { fetchUsersBatch } from './internal-clients.js';

export type NotificationCategory =
  | 'enrollment'
  | 'submission'
  | 'evaluation'
  | 'material'
  | 'system'
  | 'club_approval'
  | 'club_report'
  | 'level_progression'
  | 'purchase_order'
  | 'equipment_reservation'
  | 'catalog_match'
  | 'project_gate'
  | 'commission_evaluation';

export type NotificationMessage = {
  notificationId: string;
  recipientUserId: string;
  recipientEmail?: string | null;
  category: NotificationCategory;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
};

export interface NotificationChannel {
  readonly name: string;
  send(message: NotificationMessage): Promise<boolean>;
}

let smtpTransporter: Transporter | null = null;

/**
 * Krijon ose ripërdor transporter-in nodemailer sipas flags efektive smtpEnabled
 * (e lexuar nga core.system_settings me fallback ne env.SMTP_ENABLED).
 */
function getSmtpTransporter(smtpEnabled: boolean): Transporter | null {
  if (!smtpEnabled || !env.SMTP_HOST.trim()) {
    return null;
  }
  if (!smtpTransporter) {
    smtpTransporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ...(env.SMTP_USER
        ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } }
        : {}),
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 10_000,
    });
  }
  return smtpTransporter;
}

export class InAppChannel implements NotificationChannel {
  readonly name = 'in_app';

  async send(message: NotificationMessage): Promise<boolean> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO core.notifications
         (id, recipient_user_id, category, title, body, payload, channel_email_sent, is_read)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, FALSE, FALSE)
       RETURNING id`,
      [
        message.notificationId,
        message.recipientUserId,
        message.category,
        message.title,
        message.body,
        JSON.stringify(message.payload ?? {}),
      ],
    );
    return rows.length > 0;
  }
}

export class SmtpChannel implements NotificationChannel {
  readonly name = 'smtp';

  constructor(
    private readonly log: FastifyBaseLogger,
    private readonly smtpEnabled: boolean,
  ) {}

  async send(message: NotificationMessage): Promise<boolean> {
    const transporter = getSmtpTransporter(this.smtpEnabled);
    if (!transporter || !message.recipientEmail) {
      return false;
    }

    try {
      await transporter.sendMail({
        from: env.SMTP_FROM,
        to: message.recipientEmail,
        subject: `[Klubet e Shkollës] ${message.title}`,
        text: message.body,
      });
      await db.query(
        `UPDATE core.notifications SET channel_email_sent = TRUE WHERE id = $1`,
        [message.notificationId],
      );
      return true;
    } catch (err) {
      this.log.warn(
        { err, notificationId: message.notificationId },
        'SMTP delivery failed; in-app notification remains saved.',
      );
      return false;
    }
  }
}

export async function dispatchNotifications(
  input: {
    recipientUserIds: string[];
    category: NotificationCategory;
    title: string;
    body: string;
    payload?: Record<string, unknown>;
  },
  log: FastifyBaseLogger,
): Promise<{
  in_app_saved: number;
  email_sent: number;
  email_failed: number;
  smtp_enabled: boolean;
}> {
  // Lexo smtp_enabled realisht nga core.system_settings (fallback: env.SMTP_ENABLED)
  const smtpEnabled = await getSettingBoolean('smtp_enabled', env.SMTP_ENABLED, log);

  const uniqueRecipients = Array.from(new Set(input.recipientUserIds));
  const inApp = new InAppChannel();
  const smtp = new SmtpChannel(log, smtpEnabled);

  const userProfiles = smtpEnabled
    ? await fetchUsersBatch(uniqueRecipients, log)
    : new Map();

  let inAppSaved = 0;
  let emailSent = 0;
  let emailFailed = 0;

  for (const recipientUserId of uniqueRecipients) {
    const notificationId = crypto.randomUUID();
    const userSummary = userProfiles.get(recipientUserId) as { email?: string | null } | undefined;

    const message: NotificationMessage = {
      notificationId,
      recipientUserId,
      recipientEmail: userSummary?.email ?? null,
      category: input.category,
      title: input.title,
      body: input.body,
      payload: input.payload,
    };

    const saved = await inApp.send(message);
    if (saved) {
      inAppSaved++;
    }

    if (smtpEnabled && message.recipientEmail) {
      const sent = await smtp.send(message);
      if (sent) {
        emailSent++;
      } else {
        emailFailed++;
      }
    }
  }

  return {
    in_app_saved: inAppSaved,
    email_sent: emailSent,
    email_failed: emailFailed,
    smtp_enabled: smtpEnabled,
  };
}
