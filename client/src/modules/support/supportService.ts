export type SupportPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type SupportAssignee = { id: string; fullName: string; businessName: string | null };
export type SupportReplyTemplate = { id: string; title: string; body: string; isActive: boolean; version: number };
export type SupportInternalNote = { id: string; body: string; createdAt: string; author: { fullName: string } | null };
export type SupportSatisfaction = { rating: number; comment: string | null; createdAt: string };
export type SatisfactionSummary = { count: number; average: number | null; counts: number[] };

export interface SupportTicketSummary {
  id: string;
  name: string;
  email: string;
  subject: string;
  status: 'OPEN' | 'REPLIED' | 'CLOSED';
  priority: SupportPriority;
  assignedAdmin: SupportAssignee | null;
  createdAt: string;
  waitingSince?: string | null;
  waitingOver24Hours?: boolean;
}

export interface SupportReply {
  id: string;
  body: string;
  deliveryStatus: 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
  createdAt: string;
  sentAt: string | null;
  direction?: 'ADMIN' | 'USER';
}

export interface SupportTicket extends SupportTicketSummary {
  satisfaction: SupportSatisfaction | null;
  assignedAdminId: string | null;
  triageVersion: number;
  message: string;
  replies: SupportReply[];
  page?: string | null;
  appVersion?: string | null;
  screenshot?: string | null;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch('/api/v1' + path, { ...options, credentials: 'include' });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) {
    const message = typeof result?.error === 'string' ? result.error : result?.error?.message;
    throw new Error(message || (response.status === 403 ? 'Support administrator access required.' : 'Request failed. Please try again.'));
  }
  return result.data as T;
}

const json = (method: string, body: object): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const supportService = {
  submit: (body: { name: string; email: string; subject: string; message: string; page?: string; appVersion?: string; screenshot?: string }, authenticated = false) =>
    request<{ id: string }>(authenticated ? '/support/my-tickets' : '/support/tickets', json('POST', body)),
  adminAccess: (signal?: AbortSignal) => request<{ allowed: boolean; workspaceAllowed: boolean }>('/support/admin-access', { signal }),
  list: (page: number, signal?: AbortSignal, priority?: SupportPriority, waiting = false) =>
    request<{ tickets: SupportTicketSummary[]; total: number; waitingCount: number }>('/admin/support/tickets?page=' + page +
      (priority ? '&priority=' + priority : '') + (waiting ? '&waiting=over24h' : ''), { signal }),
  assignees: (signal?: AbortSignal) => request<SupportAssignee[]>('/admin/support/assignees', { signal }),
  satisfaction: (signal?: AbortSignal) => request<SatisfactionSummary>('/admin/support/satisfaction', { signal }),
  templates: (signal?: AbortSignal) => request<SupportReplyTemplate[]>('/admin/support/reply-templates', { signal }),
  createTemplate: (requestId: string, title: string, body: string) =>
    request<SupportReplyTemplate>('/admin/support/reply-templates', json('POST', { requestId, title, body })),
  updateTemplate: (template: SupportReplyTemplate) => request<SupportReplyTemplate>('/admin/support/reply-templates/' + encodeURIComponent(template.id),
    json('PATCH', { title: template.title, body: template.body, isActive: template.isActive, expectedVersion: template.version })),
  internalNotes: (id: string, page: number, signal?: AbortSignal) => request<{ notes: SupportInternalNote[]; hasMore: boolean }>(
    '/admin/support/tickets/' + encodeURIComponent(id) + '/internal-notes?page=' + page, { signal }),
  addInternalNote: (id: string, requestId: string, body: string) => request<SupportInternalNote>(
    '/admin/support/tickets/' + encodeURIComponent(id) + '/internal-notes', json('POST', { requestId, body })),
  triage: (id: string, body: { priority: SupportPriority; assignedAdminId: string | null; expectedVersion: number }) =>
    request<SupportTicket>('/admin/support/tickets/' + encodeURIComponent(id) + '/triage', json('PATCH', body)),
  ticket: (id: string, signal?: AbortSignal) => request<SupportTicket>('/admin/support/tickets/' + encodeURIComponent(id), { signal }),
  status: (id: string, status: 'OPEN' | 'CLOSED') =>
    request<SupportTicketSummary>('/admin/support/tickets/' + encodeURIComponent(id), json('PATCH', { status })),
  reply: (id: string, requestId: string, body: string) =>
    request<SupportReply>('/admin/support/tickets/' + encodeURIComponent(id) + '/reply', json('POST', { requestId, body })),
};
