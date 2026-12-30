import type { SupportRequest } from './types';

type SlaRequest = Pick<SupportRequest, 'status' | 'deadline_at'>;

export function isRequestOverdue(request: SlaRequest, now = Date.now()): boolean {
  return request.status !== 'closed' && request.deadline_at != null && Date.parse(request.deadline_at) < now;
}

export function formatRequestDeadline(deadline: string | null): string {
  return deadline === null ? 'Срок не задан' : new Date(deadline).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}
