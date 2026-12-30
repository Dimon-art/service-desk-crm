import type { SupportRequest } from './types';

type SlaRequest = Pick<SupportRequest, 'id' | 'status' | 'created_at'>;

// Preserve the current demo SLA rule until requests have stored deadlines.
export function isRequestOverdue(request: SlaRequest): boolean {
  return request.status !== 'closed' && request.id % 5 === 0;
}

export function getRequestDeadline(request: SlaRequest): Date {
  const days = isRequestOverdue(request) ? -1 : 3;
  return new Date(Date.parse(request.created_at) + days * 24 * 60 * 60 * 1000);
}
