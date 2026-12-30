export type Role = 'manager' | 'executor' | 'requester';

export interface User {
  id: number;
  email: string;
  password_hash: string;
  role: Role;
  name: string;
  created_at: string;
}

export interface Session {
  token: string;
  user_id: number;
  created_at: string;
  expires_at: string;
}

export interface Request {
  id: number;
  requester_name: string;
  requester_email: string;
  requester_id?: number | null;
  title: string;
  description: string;
  status:
    | 'new'
    | 'assigned'
    | 'in_progress'
    | 'need_info'
    | 'completed'
    | 'awaiting_confirmation'
    | 'confirmed'
    | 'closed';
  manager_comment: string;
  requester_comment?: string;
  assignee: string;
  assignee_id?: number | null;
  assigned_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
  deadline_at: string | null;
  access_token?: string;
}

export interface RequestStatusLog {
  id: number;
  request_id: number;
  status: Request['status'];
  note?: string;
  created_at: string;
}

export interface Escalation {
  id: number;
  request_id: number;
  type: string;
  status: string;
  manager_note?: string;
  created_at: string;
  resolved_at: string | null;
}

export interface Notification {
  id: number;
  request_id: number;
  recipient_email: string;
  subject: string;
  body: string;
  sent_at: string;
}

export interface DBStructure {
  requests: Request[];
  archived_requests: Request[];
  request_status_log: RequestStatusLog[];
  escalations: Escalation[];
  notifications: Notification[];
  users: User[];
  sessions: Session[];
}
