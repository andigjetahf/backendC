import { z } from 'zod';

// Rolet zyrtare globale te shkolles (sinkronizuar me dbC migracionin 007)
export const SchoolRoleSchema = z.enum([
  'Admin',
  'Drejtoria',
  'Zyra_Mesimore',
  'Shef_Departamenti',
  'Mesues',
  'Nxenes',
]);
export type SchoolRole = z.infer<typeof SchoolRoleSchema>;

export const ErrorEnvelopeSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
  trace_id: z.string(),
});

export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
