import { apiRequest } from './client';
import type { SettingsDocument } from '../features/settings/settings.api';
export interface PendingStudy {
  id: string;
  index: number;
  phase: string;
  total: number;
}
export interface WorkspaceBootstrap {
  settings: SettingsDocument;
  learn: PendingStudy | null;
  review: PendingStudy | null;
}
// A short completed-read cache bridges the parent/provider and lazy workspace mount.
// All study/settings writes invalidate this scope before and after dispatch.
export function workspaceBootstrap(signal: AbortSignal) {
  return apiRequest<WorkspaceBootstrap>('/api/workspace/bootstrap', {
    signal,
    cacheTtlMs: 15000,
  });
}
