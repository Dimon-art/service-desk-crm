import express from 'express';
import path from 'path';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';

import { openStorage } from './storage';
import { isIsoTimestamp, isScryptPasswordHash, parseSnapshotJson, SnapshotError, validateSnapshot } from './snapshot';
import type { Request, User } from './storage-types';
import { getAllowedTransitions } from './src/lifecycle';

const app = express();
const PORT = 3000;

app.set('trust proxy', false);
app.use('/api/backup/import', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));

// ---------- HTML escape ----------
function escapeHtml(str: string): string {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
}

// ---------- Password hashing (scrypt, built-in) ----------
function hashPassword(password: string, salt?: string): string {
  const s = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, s, 64).toString('hex');
  return `${s}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  if (!isScryptPasswordHash(stored)) return false;
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
  } catch {
    return false;
  }
}

// ---------- Paths & types ----------
const dbPath = path.resolve(process.env.SQLITE_PATH || 'data.sqlite');
const storage = openStorage(dbPath);
const { loadDatabase } = storage;

function generateToken(): string {
  return crypto.randomUUID();
}

// ---------- Bootstrap: создаём админа при первом старте ----------
function ensureDefaultUsers() {
  storage.transaction(() => {
    if (storage.hasUsers()) return;
    if (storage.hasAllocatedUsers()) {
      throw new Error('SQLite has no users after previous initialization.');
    }
    const adminPassword = process.env.ADMIN_PASSWORD;
    if (!adminPassword) {
      throw new Error('ADMIN_PASSWORD is required for initial administrator setup.');
    }
    storage.insert('users', {
      id: storage.nextId('users'),
      email: (process.env.ADMIN_EMAIL || 'admin@example.com').toLowerCase().trim(),
      password_hash: hashPassword(adminPassword),
      role: 'manager',
      name: 'Администратор',
      created_at: new Date().toISOString(),
    });
    console.log('Initial administrator configured.');
  });
}

// ---------- Sessions ----------
function parseSessionToken(req: express.Request): string | null {
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)session=([^;]+)/);
  return match ? match[1] : null;
}

function getCurrentUser(req: express.Request): User | null {
  const token = parseSessionToken(req);
  if (!token) return null;
  return storage.getSessionUser(token, new Date().toISOString());
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Требуется вход' });
  (req as any).user = user;
  next();
}

function requireManager(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = getCurrentUser(req);
  if (!user || user.role !== 'manager') {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }
  (req as any).user = user;
  next();
}

function writeRoute(
  handler: (req: express.Request, res: express.Response) => express.Response | (() => void),
  access?: 'authenticated' | 'manager',
): express.RequestHandler {
  return (req, res) => {
    try {
      const respond = storage.transaction(() => {
        if (access) {
          const user = getCurrentUser(req);
          if (access === 'manager' && user?.role !== 'manager') {
            return res.status(403).json({ error: 'Доступ запрещён' });
          }
          if (!user) return res.status(401).json({ error: 'Требуется вход' });
          (req as any).user = user;
        }
        return handler(req, res);
      });
      if (typeof respond === 'function') respond();
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
    }
  };
}

// ---------- Login rate limit ----------
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW = 15 * 60 * 1000;
const loginAttempts = new Map<string, { count: number; expiresAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [ip, attempt] of loginAttempts) {
    if (attempt.expiresAt <= now) loginAttempts.delete(ip);
  }
}, 60_000).unref();

// ---------- Auth routes ----------
app.post('/api/login', writeRoute((req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const currentTime = Date.now();
  const attempt = loginAttempts.get(ip);

  if (attempt && attempt.count >= LOGIN_LIMIT && attempt.expiresAt > currentTime) {
    res.setHeader('Retry-After', String(Math.ceil((attempt.expiresAt - currentTime) / 1000)));
    return res.status(429).json({ error: 'Слишком много попыток входа. Попробуйте позже.' });
  }

  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ error: 'Email и пароль обязательны' });
  }

  const user = storage.getUserByEmail(email.toLowerCase().trim());

  if (!user || !verifyPassword(password, user.password_hash)) {
    const count = attempt && attempt.expiresAt > currentTime ? attempt.count + 1 : 1;
    loginAttempts.set(ip, {
      count,
      expiresAt: count >= LOGIN_LIMIT || count === 1
        ? currentTime + LOGIN_WINDOW
        : attempt!.expiresAt,
    });
    return res.status(401).json({ error: 'Неверный email или пароль' });
  }

  loginAttempts.delete(ip);

  const token = crypto.randomUUID();
  const now = new Date();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  storage.insert('sessions', {
    token,
    user_id: user.id,
    created_at: now.toISOString(),
    expires_at: expires.toISOString(),
  });
  return () => {
    res.cookie('session', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 86400000,
    });

    res.json({ id: user.id, email: user.email, name: user.name, role: user.role });
  };
}));

app.post('/api/logout', writeRoute((req, res) => {
  const token = parseSessionToken(req);
  if (token) storage.deleteSession(token);
  return () => {
    res.clearCookie('session');
    res.json({ ok: true });
  };
}));

app.get('/api/me', (req, res) => {
  const user = getCurrentUser(req);
  if (!user) return res.status(401).json({ error: 'Не авторизован' });
  res.json({ id: user.id, email: user.email, name: user.name, role: user.role });
});

// ---------- Users management (manager only) ----------
app.get('/api/users', requireManager, (_req, res) => {
  const db = loadDatabase();
  const users = (db.users || []).map(u => ({ id: u.id, email: u.email, name: u.name, role: u.role, created_at: u.created_at }));
  res.json(users);
});

app.post('/api/users', writeRoute((req, res) => {
  const { email, password, name, role } = req.body || {};
  if (!email || !password || !name || !role) {
    return res.status(400).json({ error: 'Заполните email, пароль, имя и роль' });
  }
  if (!['manager', 'executor', 'requester'].includes(role)) {
    return res.status(400).json({ error: 'Недопустимая роль' });
  }
  const cleanEmail = String(email).toLowerCase().trim();
  if (password.length < 6) return res.status(400).json({ error: 'Пароль минимум 6 символов' });

  if (storage.getUserByEmail(cleanEmail)) {
    return res.status(400).json({ error: 'Пользователь с таким email уже существует' });
  }
  const nextId = storage.nextId('users');
  const user: User = {
    id: nextId,
    email: cleanEmail,
    password_hash: hashPassword(password),
    role,
    name: escapeHtml(String(name).trim()),
    created_at: new Date().toISOString(),
  };
  storage.insert('users', user);
  return () => res.status(201).json({ id: user.id, email: user.email, name: user.name, role: user.role });
}, 'manager'));

app.delete('/api/users/:id', writeRoute((req, res) => {
  const id = parseInt(req.params.id, 10);
  const me = (req as any).user as User;
  if (id === me.id) return res.status(400).json({ error: 'Нельзя удалить самого себя' });

  storage.deleteUser(id);
  return () => res.json({ ok: true });
}, 'manager'));

// ---------- Requests: helper ----------
function canSeeRequest(user: User | null, req: Request, accessToken?: string): boolean {
  if (user?.role === 'manager') return true;
  if (user?.role === 'executor' && req.assignee_id === user.id) return true;
  if (user?.role === 'requester' && req.requester_email === user.email) return true;
  if (!user && accessToken && req.access_token === accessToken) return true;
  return false;
}

// ---------- GET /api/requests ----------
function requestForUser(request: Request, user: User | null): Request {
  if (user?.role !== 'executor') return request;

  const { access_token, ...visibleRequest } = request;
  const parts = (request.requester_email || '').split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ...visibleRequest, requester_email: '' };
  }

  const [local, domain] = parts;
  const maskedLocal = local.length > 2
    ? local[0] + '*'.repeat(local.length - 2) + local[local.length - 1]
    : local[0] + '*';
  return { ...visibleRequest, requester_email: `${maskedLocal}@${domain}` };
}

app.get('/api/requests', async (req, res) => {
  try {
    const status = req.query.status as string | undefined;
    const accessToken = req.query.accessToken as string | undefined;
    const user = getCurrentUser(req);
    const db = loadDatabase();
    let requests = db.requests;

    if (status) requests = requests.filter(r => r.status === status);

    // Filter by role
    if (user?.role === 'manager') {
      // all
    } else if (user?.role === 'executor') {
      requests = requests.filter(r => r.assignee_id === user.id);
    } else if (user?.role === 'requester') {
      requests = requests.filter(r => r.requester_email === user.email);
    } else if (accessToken) {
      requests = requests.filter(r => r.access_token === accessToken);
    } else {
      return res.status(401).json({ error: 'Требуется вход или токен доступа' });
    }

    const sorted = [...requests].sort((a, b) => b.id - a.id);

    const secureRequests = sorted.map(request => requestForUser(request, user));

    const page = parseInt(req.query.page as string, 10);
    const limit = parseInt(req.query.limit as string, 10);
    if (!isNaN(page) && !isNaN(limit) && page > 0 && limit > 0) {
      const startIndex = (page - 1) * limit;
      const paginatedItems = secureRequests.slice(startIndex, startIndex + limit);
      res.setHeader('X-Total-Count', secureRequests.length.toString());
      res.setHeader('X-Total-Pages', Math.ceil(secureRequests.length / limit).toString());
      res.setHeader('X-Current-Page', page.toString());
      return res.json(paginatedItems);
    }

    res.json(secureRequests);
  } catch (error: any) {
    res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
  }
});

app.get('/api/dashboard', requireAuth, (req, res) => {
  const user: User = (req as any).user;
  const db = loadDatabase();
  const active = db.requests.filter(request => canSeeRequest(user, request));
  const activeIds = new Set(active.map(request => request.id));
  const archived = [...new Map(
    db.archived_requests.filter(request => !activeIds.has(request.id) && canSeeRequest(user, request))
      .map(request => [request.id, request]),
  ).values()];
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    userId: user.id,
    requests: active.sort((a, b) => b.id - a.id).map(request => requestForUser(request, user)),
    archivedCount: archived.length,
    archivedRequests: user.role === 'manager' ? archived.sort((a, b) => b.id - a.id) : [],
    team: user.role === 'manager'
      ? db.users.filter(member => member.role !== 'requester').map(({ id, name, role }) => ({ id, name, role }))
      : [],
  });
});

// ---------- GET archived (manager only) ----------
app.get('/api/archived-requests', requireManager, async (req, res) => {
  try {
    const q = (req.query.q as string | undefined)?.toLowerCase().trim();
    const db = loadDatabase();
    let archived = [...db.archived_requests];
    if (q) {
      archived = archived.filter(r =>
        r.title.toLowerCase().includes(q) ||
        r.requester_name.toLowerCase().includes(q) ||
        (r.assignee || '').toLowerCase().includes(q) ||
        r.id.toString() === q
      );
    }
    const sorted = archived.sort((a, b) => b.id - a.id);
    res.json(sorted);
  } catch (error: any) {
    res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
  }
});

// ---------- GET request by id ----------
app.get('/api/requests/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const accessToken = req.query.accessToken as string | undefined;
    const user = getCurrentUser(req);
    const db = loadDatabase();
    const foundRequest = db.requests.find(r => r.id === id) || db.archived_requests.find(r => r.id === id);
    if (!foundRequest) return res.status(404).json({ error: 'Заявка не найдена' });

    if (!canSeeRequest(user, foundRequest, accessToken)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }

    res.json(requestForUser(foundRequest, user));
  } catch (error: any) {
    res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
  }
});

// ---------- Simulated email ----------
function simulateEmailNotification(requestId: number, subject: string) {
  storage.insert('notifications', {
    id: storage.nextId('notifications'),
    request_id: requestId,
    recipient_email: '',
    subject,
    body: '',
    sent_at: new Date().toISOString(),
  });
}

// ---------- POST create request (public + logged) ----------
app.post('/api/requests', writeRoute((req, res) => {
  const { requester_name, requester_email, title, description } = req.body || {};
  const user = getCurrentUser(req);

  if (!requester_name || !requester_name.trim()) return res.status(400).json({ error: 'Введите имя.' });
  if (!requester_email || !requester_email.trim() || !requester_email.includes('@')) {
    return res.status(400).json({ error: 'Введите корректный email.' });
  }
  if (!title || !title.trim()) return res.status(400).json({ error: 'Заполните тему.' });
  if (!description || !description.trim()) return res.status(400).json({ error: 'Добавьте описание.' });

  if (requester_name.length > 100) return res.status(400).json({ error: 'Имя до 100 символов.' });
  if (requester_email.length > 100) return res.status(400).json({ error: 'Email до 100 символов.' });
  if (title.length > 200) return res.status(400).json({ error: 'Тема до 200 символов.' });
  if (description.length > 5000) return res.status(400).json({ error: 'Описание до 5000 символов.' });

  const cleanName = escapeHtml(requester_name.trim());
  const cleanEmail = escapeHtml(requester_email.trim()).toLowerCase();
  const cleanTitle = escapeHtml(title.trim());
  const cleanDescription = escapeHtml(description.trim());

  const now = new Date().toISOString();
  const nextId = storage.nextId('requests');
  const accessToken = generateToken();

  const newRequest: Request = {
    id: nextId,
    requester_name: cleanName,
    requester_email: cleanEmail,
    requester_id: user?.id ?? null,
    title: cleanTitle,
    description: cleanDescription,
    status: 'new',
    manager_comment: '',
    assignee: '',
    assignee_id: null,
    assigned_at: null,
    accepted_at: null,
    completed_at: null,
    confirmed_at: null,
    created_at: now,
    updated_at: now,
    deadline_at: new Date(Date.parse(now) + 72 * 60 * 60 * 1000).toISOString(),
    access_token: accessToken,
  };

  storage.insert('requests', newRequest);

  storage.insert('request_status_log', {
    id: storage.nextId('request_status_log'),
    request_id: nextId,
    status: 'new',
    note: 'Заявка создана',
    created_at: now,
  });

  simulateEmailNotification(nextId, `Заявка #${nextId} создана`);

  return () => res.status(201).json(newRequest);
}));

// ---------- PUT update request (manager or assigned executor) ----------
app.put('/api/requests/:id', writeRoute((req, res) => {
  const user = (req as any).user as User;
  const id = parseInt(req.params.id, 10);
  const { status, manager_comment, assignee, assignee_id, expectedUpdatedAt, deadline_at } = req.body || {};

  const validStatuses = ['new', 'assigned', 'in_progress', 'need_info', 'completed', 'awaiting_confirmation', 'confirmed', 'closed'];
  if (status && !validStatuses.includes(status)) return res.status(400).json({ error: 'Недопустимый статус' });
  if (manager_comment !== undefined && (typeof manager_comment !== 'string' || manager_comment.length > 5000)) {
    return res.status(400).json({ error: 'Комментарий должен быть строкой длиной до 5000 символов.' });
  }

  const existing = storage.getActiveRequest(id);
  if (!existing) return res.status(404).json({ error: 'Заявка не найдена' });

  // Access check
  const isManagerUser = user.role === 'manager';
  const isAssignedExecutor = user.role === 'executor' && existing.assignee_id === user.id;
  if (!isManagerUser && !isAssignedExecutor) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }

  if (deadline_at !== undefined) {
    if (!isManagerUser) return res.status(403).json({ error: 'Срок может изменить только руководитель.' });
    if (expectedUpdatedAt === undefined) return res.status(400).json({ error: 'Для изменения срока требуется версия заявки.' });
  }

  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== existing.updated_at) {
    return res.status(409).json({ error: 'Заявка изменилась. Проверьте актуальные данные перед сохранением.' });
  }

  let deadline = existing.deadline_at;
  if (deadline_at !== undefined) {
    if (typeof deadline_at !== 'string' || !isIsoTimestamp(deadline_at)) {
      return res.status(400).json({ error: 'Укажите корректную дату и время срока.' });
    }
    deadline = new Date(deadline_at).toISOString();
    if (!/^\d{4}-/.test(deadline) || Date.parse(deadline) < Date.parse(existing.created_at)) {
      return res.status(400).json({ error: 'Срок должен быть не раньше даты создания заявки.' });
    }
  }

  if (status && status !== existing.status) {
    const allowed = getAllowedTransitions(existing.status, user.role);
    if (!allowed.includes(status)) {
      if (!isManagerUser) {
        return res.status(403).json({ error: `Исполнитель не может перевести заявку из "${existing.status}" в "${status}"` });
      }
      return res.status(400).json({ error: `Недопустимый переход из "${existing.status}" в "${status}". Разрешено: ${allowed.join(', ')}` });
    }
  }

  const now = new Date(Math.max(Date.now(), (Date.parse(existing.updated_at) || 0) + 1)).toISOString();
  const statusChanged = status && status !== existing.status;
  const updatedStatus = (status || existing.status) as Request['status'];

  const cleanComment = manager_comment !== undefined ? escapeHtml(String(manager_comment).trim()) : existing.manager_comment;
  if (statusChanged && updatedStatus === 'need_info' && (!cleanComment.trim() || cleanComment === existing.manager_comment)) {
    return res.status(400).json({ error: 'Укажите, какие сведения нужны от заявителя.' });
  }

  if (!isManagerUser && (assignee_id !== undefined || assignee !== undefined)) {
    return res.status(403).json({ error: 'Назначать исполнителя может только руководитель' });
  }

  if (assignee !== undefined) {
    return res.status(400).json({ error: 'Используйте ID исполнителя' });
  }

  const requestedExecutor = Number.isSafeInteger(assignee_id) ? storage.getUser(assignee_id) : undefined;
  let cleanAssignee = existing.assignee;
  let newAssigneeId = existing.assignee_id ?? null;

  if (isManagerUser && assignee_id !== undefined) {
    if (assignee_id === null) {
      if (updatedStatus !== 'new') {
        return res.status(400).json({ error: 'Нельзя снять исполнителя с назначенной заявки' });
      }

      cleanAssignee = '';
      newAssigneeId = null;
    } else {
      if (requestedExecutor?.role !== 'executor') {
        return res.status(400).json({ error: 'Исполнитель не найден' });
      }

      cleanAssignee = escapeHtml(requestedExecutor.name);
      newAssigneeId = requestedExecutor.id;
    }
  }

  const lifecycleUpdate: Partial<Request> = {};

  if (isManagerUser && statusChanged && updatedStatus === 'assigned') {
    if (newAssigneeId === null || storage.getUser(newAssigneeId)?.role !== 'executor') return res.status(400).json({ error: 'Для статуса «Назначена» укажите исполнителя.' });
    lifecycleUpdate.assignee = cleanAssignee;
    lifecycleUpdate.assignee_id = newAssigneeId ?? null;
    lifecycleUpdate.assigned_at = now;
  }
  if (isManagerUser && assignee_id !== undefined) {
    lifecycleUpdate.assignee = cleanAssignee;
    lifecycleUpdate.assignee_id = newAssigneeId ?? null;
  }
  if (statusChanged && updatedStatus === 'in_progress' && existing.status === 'assigned') {
    lifecycleUpdate.accepted_at = now;
  }
  if (statusChanged && updatedStatus === 'completed') lifecycleUpdate.completed_at = now;
  if (statusChanged && updatedStatus === 'confirmed') lifecycleUpdate.confirmed_at = now;

  const updated: Request = {
    ...existing,
    ...lifecycleUpdate,
    status: updatedStatus,
    manager_comment: cleanComment,
    deadline_at: deadline,
    updated_at: now,
  };

  if (statusChanged) {
    storage.insert('request_status_log', {
      id: storage.nextId('request_status_log'),
      request_id: id,
      status: updatedStatus,
      note: `Статус изменён на "${updatedStatus}" (${user.name})`,
      created_at: now,
    });

    simulateEmailNotification(id, `Статус заявки #${id}: "${updatedStatus}"`);
  }

  if (deadline !== existing.deadline_at) {
    storage.insert('request_status_log', {
      id: storage.nextId('request_status_log'),
      request_id: id,
      status: updatedStatus,
      note: `Срок изменён: ${existing.deadline_at ?? 'не задан'} → ${deadline} (${user.name}, ID ${user.id})`,
      created_at: now,
    });
  }

  storage.updateRequest(updated);
  return () => res.json(requestForUser(updated, user));
}, 'authenticated'));

// ---------- Requester response (via access_token) ----------
app.post('/api/requests/:id/requester-response', writeRoute((req, res) => {
  const id = parseInt(req.params.id, 10);
  const { accessToken, comment, decision, expectedUpdatedAt } = req.body || {};
  if (typeof accessToken !== 'string' || !accessToken) {
    return res.status(400).json({ error: 'Требуется токен доступа' });
  }

  const existing = storage.getActiveRequest(id);
  if (!existing) return res.status(404).json({ error: 'Заявка не найдена' });
  if (existing.access_token !== accessToken) return res.status(403).json({ error: 'Неверный токен' });
  if (req.body.deadline_at !== undefined) {
    return res.status(403).json({ error: 'Срок может изменить только руководитель.' });
  }
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== existing.updated_at) {
    return res.status(409).json({ error: 'Заявка изменилась. Проверьте актуальные данные перед отправкой.' });
  }

  const now = new Date(Math.max(Date.now(), (Date.parse(existing.updated_at) || 0) + 1)).toISOString();
  let updated: Request;
  if (decision === undefined && existing.status === 'need_info') {
    if (typeof comment !== 'string' || !comment.trim() || comment.length > 5000) {
      return res.status(400).json({ error: 'Введите ответ длиной до 5000 символов.' });
    }
    updated = {
      ...existing,
      requester_comment: comment.trim(),
      updated_at: now,
    };
  } else if (existing.status === 'awaiting_confirmation' && (decision === 'confirmed' || decision === 'rejected')) {
    const status = decision === 'confirmed' ? 'confirmed' : 'in_progress';
    updated = {
      ...existing,
      status,
      updated_at: now,
      ...(decision === 'confirmed' ? { confirmed_at: now } : {}),
    };
    storage.insert('request_status_log', {
      id: storage.nextId('request_status_log'),
      request_id: id,
      status,
      note: decision === 'confirmed' ? 'Заявитель подтвердил' : 'Заявитель вернул в работу',
      created_at: now,
    });
  } else {
    return res.status(400).json({ error: 'Действие недоступно для текущего статуса заявки.' });
  }

  storage.updateRequest(updated);
  return () => res.json(updated);
}));

// ---------- Status history ----------
app.get('/api/requests/:id/status-history', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = loadDatabase();
    const foundRequest = db.requests.find(r => r.id === id) || db.archived_requests.find(r => r.id === id);
    if (!foundRequest) return res.status(404).json({ error: 'Заявка не найдена' });

    const user = getCurrentUser(req);
    const accessToken = typeof req.query.accessToken === 'string' ? req.query.accessToken : undefined;

    if (!canSeeRequest(user, foundRequest, accessToken)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }

    const logs = db.request_status_log.filter(l => l.request_id === id).sort((a, b) => b.id - a.id);
    res.json(logs);
  } catch (error: any) {
    res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
  }
});

// ---------- Notifications ----------
app.get('/api/requests/:id/notifications', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const db = loadDatabase();
    const foundRequest = db.requests.find(r => r.id === id) || db.archived_requests.find(r => r.id === id);
    if (!foundRequest) return res.status(404).json({ error: 'Заявка не найдена' });

    const user = getCurrentUser(req);
    const accessToken = typeof req.query.accessToken === 'string' ? req.query.accessToken : undefined;

    if (!canSeeRequest(user, foundRequest, accessToken)) {
      return res.status(403).json({ error: 'Доступ запрещён' });
    }

    const list = (db.notifications || []).filter(n => n.request_id === id).sort((a, b) => b.id - a.id);
    res.json(list.map(({ id, request_id, sent_at }) => ({ id, request_id, sent_at })));
  } catch (error: any) {
    res.status(500).json({ error: 'Не удалось выполнить операцию с хранилищем.' });
  }
});

// ---------- Backup ----------
app.get('/api/backup/export', requireManager, async (_req, res) => {
  const db = loadDatabase();
  res.setHeader('Content-disposition', 'attachment; filename=backup.json');
  res.setHeader('Content-type', 'application/json');
  res.json(db);
});

app.post('/api/backup/import', writeRoute((req, res) => {
  if (!Buffer.isBuffer(req.body)) {
    return res.status(400).json({ error: 'Ожидается JSON.' });
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(req.body);
  } catch {
    return res.status(400).json({ error: 'Ожидается JSON в UTF-8.' });
  }
  try {
    const snapshot = validateSnapshot(parseSnapshotJson(text), false);
    const current = (req as any).user as User;
    const loginEmail = current.email.toLowerCase().trim();
    const retained = snapshot.users.find(user => user.email === loginEmail && user.role === 'manager');
    if (!retained || retained.password_hash !== current.password_hash) {
      return res.status(400).json({ error: 'Импорт должен сохранить логин, роль и пароль текущего руководителя.' });
    }
    storage.replaceSnapshot(snapshot);
  } catch (error) {
    if (!(error instanceof SnapshotError)) throw error;
    return res.status(400).json({ error: error.message });
  }
  return () => res.json({ ok: true });
}, 'manager'));

// ---------- Bootstrap ----------
ensureDefaultUsers();
console.log('SQLite storage ready.');

// ---------- Vite / static ----------
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const publicPath = path.join(process.cwd(), 'dist', 'public');
    app.use(express.static(publicPath));
    app.get('*', (req, res) => {
      if (path.extname(req.path) || /^\/api(?:\/|$)/i.test(req.path)) return res.sendStatus(404);
      return res.sendFile(path.join(publicPath, 'index.html'));
    });
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`Server on :${PORT}`));
}

startServer();