import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';
import type { SchoolRole } from '../schemas/common.js';

export type RbacDecision = {
  allowed: boolean;
  reason: string;
  policy_version: number;
  // Sinkronizuar me kodet zyrtare te roleve ne routeC (migracioni 007)
  effective_club_role:
    | 'Mesues_Primar'
    | 'Mesues_Mentor'
    | 'Koordinator_Klubi'
    | 'Leader_Projekti'
    | 'Mesues'
    | 'Nxenes'
    | null;
};

export type UserSummary = {
  id: string;
  username: string;
  email: string | null;
  full_name: string;
  school_role: SchoolRole;
  ad_ou: string | null;
  is_active: boolean;
};

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs = env.INTERNAL_FETCH_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        'X-Internal-Service-Token': env.INTERNAL_SERVICE_TOKEN,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, status: response.status, data: null };
    }
    const data = (await response.json()) as T;
    return { ok: true, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkRbacPermission(
  input: {
    user_id: string;
    school_role: SchoolRole;
    action: string;
    // Sinkronizuar me te gjithe resource_type e suportuar nga routeC (009 & 010)
    resource_type:
      | 'system'
      | 'academic_year'
      | 'club'
      | 'module'
      | 'material'
      | 'school_material'
      | 'equipment'
      | 'quiz'
      | 'level'
      | 'project'
      | 'submission'
      | 'file'
      | 'report'
      | 'purchase_order'
      | 'equipment_reservation'
      | 'catalog_topic'
      | 'catalog_match';
    club_id?: string | null;
  },
  log: FastifyBaseLogger,
): Promise<RbacDecision> {
  const result = await fetchJsonWithTimeout<RbacDecision>(
    `${env.ROUTEC_INTERNAL_URL}/internal/rbac/check`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );

  if (!result.ok || !result.data) {
    log.warn(
      { status: result.status, action: input.action },
      'routeC unavailable during RBAC check; failing closed.',
    );
    return {
      allowed: false,
      reason: 'RBAC_UNAVAILABLE',
      policy_version: 0,
      effective_club_role: null,
    };
  }

  return result.data;
}

export async function fetchUsersBatch(
  ids: string[],
  log: FastifyBaseLogger,
): Promise<Map<string, UserSummary>> {
  const map = new Map<string, UserSummary>();
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return map;
  }

  // authC pranon deri 200 UUID per kerkese
  for (let i = 0; i < uniqueIds.length; i += 200) {
    const chunk = uniqueIds.slice(i, i + 200);
    const url = `${env.AUTHC_INTERNAL_URL}/internal/users/batch?ids=${encodeURIComponent(chunk.join(','))}`;
    const result = await fetchJsonWithTimeout<{ users: UserSummary[] }>(url, { method: 'GET' });
    if (!result.ok || !result.data) {
      log.warn({ status: result.status, count: chunk.length }, 'authC user batch enrichment unavailable.');
      continue;
    }
    for (const user of result.data.users) {
      map.set(user.id, user);
    }
  }

  return map;
}

export async function fetchClubStats<T>(
  path: string,
  log: FastifyBaseLogger,
): Promise<{ available: boolean; data: T | null }> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const result = await fetchJsonWithTimeout<T>(
    `${env.CLUBC_INTERNAL_URL}${normalizedPath}`,
    { method: 'GET' },
  );
  if (!result.ok || !result.data) {
    log.warn({ status: result.status, path: normalizedPath }, 'clubC internal stats unavailable (graceful degradation).');
    return { available: false, data: null };
  }
  return { available: true, data: result.data };
}
