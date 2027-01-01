# backendC — Core API & Orkestruesi (CT 129 — 192.168.200.41:4000)

Shërbimi qendror për **cilësimet globale (`core.system_settings`)**, **njoftimet in-app + SMTP plug-and-play (`core.notifications`)**, **raportet shkollore**, **audit log-un global (`core.global_audit_logs`)** dhe **raportimin e backup-eve (`core.backup_runs`)**.

## Konfigurimi & Ngritja

```bash
cp .env.example .env
# Plotesoni DATABASE_URL (core_user), REDIS_URL (DB 0), AUTH_REDIS_URL (DB 2),
# INTERNAL_SERVICE_TOKEN dhe (opsional) ADMIN_ALERT_USER_IDS / SMTP_*
docker compose up -d --build
```

## Autentikimi, Autorizimi & Klientët e Brendshëm

- **JWT**: Verifikohet lokalisht përmes `/.well-known/jwks.json` të `authC` + kontroll revokimi në **Redis DB 2** (`jti`, `sid`, `min_role_ver`, `user_before` + `allow_sid`).
- **`routeC`**: Kontrollon lejet **`system.configure`**, **`report.read`**, **`audit.read`**, **`backup.read`** (në përputhje me `dbC/seeds/002_seed_route.sql`; *fail-closed* nëse `routeC` nuk përgjigjet).
- **`authC`**: Pasuron raportet dhe audit log-et me emra/klasa përmes `GET /internal/users/batch` (chunk nga 200 UUID, degradim i qetë).
- **`clubC`**: Lexon statistikat përmes `/internal/stats/{overview,clubs,academic-years/:yearId}` me degradim të qetë (`source_status: 'club_service_unavailable'`).

## Endpoints Kryesorë

- `GET /api/v1/core/settings` · `PATCH /api/v1/core/settings/:key` *(validim tipi/kufijsh + audit)*
- `GET /api/v1/core/notifications` *(page/limit ose cursor, `unread_only`, `unread_count`)*
- `PATCH /api/v1/core/notifications/:id/read` · `POST /api/v1/core/notifications/read-all`
- `GET /api/v1/core/reports/{overview,clubs,academic-years/:yearId}`
- `GET /api/v1/core/audit-logs` *(filtra: `service`, `action`, `actor_id`, `from`, `to`)*
- `GET /api/v1/core/backups` *(vetëm `Admin`)*
- **[Internal — `X-Internal-Service-Token`]**:
  - `POST /internal/notifications/dispatch` (`InAppChannel` gjithmonë + `SmtpChannel` me `nodemailer` kur `SMTP_ENABLED=true`)
  - `POST /internal/audit-logs`
  - `POST /internal/backups/report` *(konverton `checksum: ""` → `NULL` dhe njofton `ADMIN_ALERT_USER_IDS` kur `status === 'failed'`)*
- `GET /healthz`, `GET /readyz` *(PG + Redis DB 0 & DB 2)*
