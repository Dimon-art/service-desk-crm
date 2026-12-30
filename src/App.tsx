import React, { useState, useEffect, useRef } from 'react';
import { 
  Home, PlusCircle, List, Server, AlertCircle, Inbox, Activity, CheckCircle, Bell, Settings, Users, BarChart3, Clock, AlertTriangle, MoreHorizontal, UserCheck, Search, ChevronRight, ArrowLeft, MessageSquare, Calendar, Mail, User, Zap, Check, BookOpen, ShieldCheck, Database, ArrowUpRight, Info, Archive, LogOut
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { SupportRequest, CreateRequestInput, RequestStatus } from './types';
import { getStatusLabel } from './statusLabels';
import HomeView from './components/HomeView.redesign';
import CreateRequestForm from './components/CreateRequestForm';
import RequestList from './components/RequestList';
import RequestDetails from './components/RequestDetails';
import RequesterView from './components/RequesterView';
import ArchiveList from './components/ArchiveList';
import LoginPage from './components/LoginPage';
import { usePolling } from './usePolling';

interface CurrentUser {
  id: number;
  email: string;
  name: string;
  role: 'manager' | 'executor' | 'requester';
}

function getRequesterParams(): { requestId: number; accessToken: string } | null {
  const params = new URLSearchParams(window.location.search);
  const requestId = params.get('requestId');
  const accessToken = params.get('accessToken');
  if (requestId && accessToken) {
    const id = parseInt(requestId, 10);
    if (!isNaN(id) && id > 0) return { requestId: id, accessToken };
  }
  return null;
}

const VIEWS = ['home', 'requests_all', 'requests_mine', 'requests_archive', 'team', 'analytics', 'settings', 'create_request', 'details_request'] as const;
type View = typeof VIEWS[number];

function readPanelRoute() {
  const params = new URLSearchParams(window.location.search);
  const value = params.get('view');
  const view = VIEWS.find(item => item === value) ?? 'home';
  const id = Number(params.get('id'));
  const source = params.get('source') === 'archive' ? 'archive' as const : 'active' as const;
  const selectedId = view === 'details_request' && Number.isSafeInteger(id) && id > 0 ? id : null;
  return { view, selectedId, source };
}

export default function App() {
  const requesterParams = getRequesterParams();

  const [user, setUser] = useState<CurrentUser | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [route, setRoute] = useState(readPanelRoute);
  const { view, selectedId: selectedRequestId, source: detailsSource } = route;
  const [requests, setRequests] = useState<SupportRequest[]>([]);
  const [archivedRequests, setArchivedRequests] = useState<SupportRequest[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [team, setTeam] = useState<{ id: number; name: string; role: string }[]>([]);
  const [hasData, setHasData] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const sessionVersion = useRef(0);
  const dataVersion = useRef(0);
  const writes = useRef(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [globalSearch, setGlobalSearch] = useState('');
  const [notifications, setNotifications] = useState<{ id: number; text: string; time: string; read: boolean }[]>([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  function navigate(next: View, selectedId: number | null = null, source: 'active' | 'archive' = 'active', replace = false) {
    const params = new URLSearchParams({ token: 'manager' });
    if (next !== 'home') params.set('view', next);
    if (selectedId !== null) params.set('id', String(selectedId));
    if (source === 'archive') params.set('source', source);
    const url = '/?' + params;
    if (url !== window.location.pathname + window.location.search) {
      if (replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
    }
    setRoute({ view: next, selectedId, source });
  }

  useEffect(() => {
    const restore = () => setRoute(readPanelRoute());
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  async function checkSession(signal?: AbortSignal) {
    const version = sessionVersion.current;
    try {
      const response = await fetch('/api/me', { credentials: 'include', cache: 'no-store', signal });
      const account = response.ok ? await response.json() : null;
      if (!signal?.aborted && version === sessionVersion.current) setUser(account);
    } catch {
      if (!signal?.aborted && version === sessionVersion.current) setSessionError('Не удалось проверить сессию.');
    } finally {
      if (!signal?.aborted && version === sessionVersion.current) setAuthChecked(true);
    }
  }

  useEffect(() => {
    if (requesterParams) return;
    const controller = new AbortController();
    void checkSession(controller.signal);
    return () => controller.abort();
  }, []);

  function clearSession() {
    sessionVersion.current++;
    setUser(null);
    setRequests([]);
    setArchivedRequests([]);
    setArchivedCount(0);
    setTeam([]);
    setHasData(false);
    setIsLoading(true);
    setError(null);
    setGlobalSearch('');
    setNotifications([]);
    setShowNotifications(false);
    setIsMobileMenuOpen(false);
    navigate('home', null, 'active', true);
  }

  const refresh = usePolling(Boolean(user) && !signingOut && !requesterParams, async signal => {
    if (!user || writes.current) return;
    const version = sessionVersion.current;
    const revision = dataVersion.current;
    const current = () => !signal.aborted && version === sessionVersion.current && revision === dataVersion.current;
    try {
      const response = await fetch('/api/dashboard', { credentials: 'include', cache: 'no-store', signal });
      if (!current()) return;
      if (response.status === 401) {
        clearSession();
        return;
      }
      if (!response.ok) throw new Error('Не удалось обновить заявки');
      const data = await response.json();
      if (!current()) return;
      if (data.userId !== user.id) {
        clearSession();
        return;
      }
      setRequests(data.requests);
      setArchivedRequests(data.archivedRequests);
      setArchivedCount(data.archivedCount);
      setTeam(data.team);
      setHasData(true);
      setError(null);
    } catch {
      if (current()) setError('Не удалось обновить заявки. Повторите попытку.');
    } finally {
      if (current()) setIsLoading(false);
    }
  });

  const handleLogout = async () => {
    clearSession();
    setSigningOut(true);
    setSessionError('');
    try {
      const response = await fetch('/api/logout', { method: 'POST', credentials: 'include' });
      if (!response.ok) throw new Error();
    } catch {
      setSessionError('Выход не подтверждён сервером. Повторите выход после восстановления связи.');
    } finally {
      setSigningOut(false);
    }
  };

  async function saveRequest(path: string, method: 'POST' | 'PUT', body: object) {
    const version = sessionVersion.current;
    dataVersion.current++;
    writes.current++;
    try {
      const response = await fetch(path, {
        method, credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (version !== sessionVersion.current) throw new Error('Сессия изменилась.');
      if (response.status === 401) clearSession();
      if (!response.ok) throw new Error(data.error || 'Не удалось сохранить заявку.');
      return data as SupportRequest;
    } finally {
      writes.current--;
      dataVersion.current++;
    }
  }

  const handleAddRequest = async (input: CreateRequestInput) => {
    const created = await saveRequest('/api/requests', 'POST', input);
    if (user?.role !== 'executor') setRequests(prev => [created, ...prev.filter(item => item.id !== created.id)]);
    refresh();
    return created;
  };

  const handleUpdateStatusAndComment = async (
    id: number, status: RequestStatus, comment: string | undefined, assigneeId: number | null | undefined, expectedUpdatedAt: string,
    deadlineAt?: string,
  ) => {
    try {
      const updated = await saveRequest('/api/requests/' + id, 'PUT', {
        status, manager_comment: comment, assignee_id: assigneeId, expectedUpdatedAt, deadline_at: deadlineAt,
      });
      if (updated.status === 'closed') {
        setRequests(prev => prev.filter(item => item.id !== id));
        setArchivedRequests(prev => [updated, ...prev.filter(item => item.id !== id)]);
        setArchivedCount(count => count + 1);
        navigate('requests_archive');
      } else {
        setRequests(prev => prev.map(item => item.id === id ? updated : item));
      }
      return updated;
    } finally {
      refresh();
    }
  };

  const selectedRequest =
    requests.find((r) => r.id === selectedRequestId) ||
    archivedRequests.find((r) => r.id === selectedRequestId);
  const executors = team.filter(member => member.role === 'executor');
  const isArchivedDetails = detailsSource === 'archive' || selectedRequest?.status === 'closed';

  const handleNotificationClick = (id: number) => setNotifications(prev => prev.map(n => n.id === id ? { ...n, read: true } : n));
  const handleMarkAllNotificationsAsRead = () => setNotifications(prev => prev.map(n => ({ ...n, read: true })));
  const unreadNotificationsCount = notifications.filter(n => !n.read).length;

  if (requesterParams) {
    return <RequesterView requestId={requesterParams.requestId} accessToken={requesterParams.accessToken} />;
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F6F8FB]">
        <div className="w-9 h-9 border-3 border-[#049460] border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!user) {
    if (signingOut) return <p className="p-6" role="status">Завершение сеанса…</p>;
    return <LoginPage errorMessage={sessionError} onRetryLogout={handleLogout} onSuccess={() => {
      setSessionError('');
      void checkSession();
    }} />;
  }

  const roleLabel = user.role === 'manager' ? 'Руководитель' : user.role === 'executor' ? 'Исполнитель' : 'Заявитель';

  return (
    <div className="min-h-screen bg-[#F6F8FB] flex text-[#14213D] antialiased font-sans select-none overflow-x-hidden">
      
      <aside className="w-[260px] bg-[#063D31] text-slate-300 flex-col justify-between shrink-0 hidden md:flex border-r border-slate-800 relative z-20">
        <div className="flex flex-col">
          <div className="p-5 border-b border-slate-800 flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[#049460] flex items-center justify-center text-white shadow-lg">
              <Inbox className="w-5 h-5" />
            </div>
            <div>
              <span className="font-bold text-white text-sm leading-tight block">Сервис заявок</span>
              <span className="text-[10px] text-slate-400 block font-semibold tracking-wider uppercase">Service Desk CRM</span>
            </div>
          </div>

          <div className="px-3 py-4 space-y-6">
            <div>
              <span className="px-3 text-[10px] font-bold text-slate-500 uppercase tracking-wider block mb-2">Управление</span>
              <nav className="space-y-1">
                {[
                  { id: 'home', icon: Home, label: 'Главная' },
                  { id: 'requests_all', icon: List, label: 'Все заявки' },
                  { id: 'requests_mine', icon: UserCheck, label: 'Мои заявки' },
                  ...(user.role === 'manager' ? [{ id: 'requests_archive', icon: Archive, label: 'Архив' }] : []),
                  ...(user.role === 'manager' ? [{ id: 'team', icon: Users, label: 'Команда' }] : []),
                  { id: 'analytics', icon: BarChart3, label: 'Аналитика' },
                  { id: 'settings', icon: Settings, label: 'Настройки' },
                ].map(({ id, icon: Icon, label }) => (
                  <button
                    key={id}
                    onClick={() => { navigate(id as View); }}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                      view === id ? 'bg-[#0F6C53] text-white shadow-md' : 'text-slate-400 hover:text-white hover:bg-white/10'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{label}</span>
                  </button>
                ))}
              </nav>
            </div>
          </div>
        </div>

        <div className="p-4 border-t border-slate-800 bg-slate-950/20">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-full bg-[#049460] flex items-center justify-center text-white font-bold text-xs">
              {user.name.charAt(0).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <span className="font-bold text-xs text-white block truncate">{user.name}</span>
              <span className="text-[10px] text-slate-400 block truncate">{roleLabel}</span>
            </div>
            <button onClick={handleLogout} title="Выйти" className="p-1.5 rounded-lg hover:bg-white/10 text-slate-400 hover:text-white transition">
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      <div className="city-bg-container flex-1 min-h-screen flex flex-col relative overflow-x-hidden">
        <div className="absolute inset-0 bg-[#0F172A]/78 backdrop-blur-[1.5px] pointer-events-none" />

        <header className="sticky top-0 z-30 bg-white/95 border-b border-slate-100 backdrop-blur-md px-4 sm:px-6 py-3 flex items-center justify-between shadow-sm relative">
          <div className="flex items-center gap-3">
            <button onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-600 md:hidden">
              <Inbox className="w-5 h-5 text-[#049460]" />
            </button>
            <a href="/" aria-label="Публичная главная" className="text-[#049460]"><Home className="w-4 h-4" /></a>
            <h2 className="text-sm font-bold text-[#14213D] leading-tight flex items-center gap-1.5 uppercase tracking-wider">
              <span className="w-1.5 h-3 bg-[#049460] rounded-full inline-block" />
              {view === 'home' && 'Главная'}
              {view === 'requests_all' && 'Все входящие обращения'}
              {view === 'requests_mine' && 'Мои заявки'}
              {view === 'requests_archive' && 'Архив закрытых заявок'}
              {view === 'team' && 'Команда Service Desk'}
              {view === 'analytics' && 'Статистический мониторинг'}
              {view === 'settings' && 'Конфигурация'}
              {view === 'create_request' && 'Регистрация инцидента'}
              {view === 'details_request' && 'Панель обработки'}
            </h2>
          </div>

          <div className="flex items-center gap-3.5">
            <div className="relative hidden lg:block w-64">
              <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
              <input
                type="text" placeholder="Глобальный поиск..." value={globalSearch}
                onChange={(e) => setGlobalSearch(e.target.value)}
                className="w-full pl-9 pr-3 py-1.5 bg-slate-50 border border-slate-200/80 focus:border-[#049460] outline-none rounded-lg text-xs text-slate-900 placeholder:text-slate-400 transition focus:bg-white"
              />
            </div>

            <button onClick={() => setShowNotifications(!showNotifications)}
              className="p-2 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200/50 text-slate-600 relative transition-all">
              <Bell className="w-4 h-4" />
              {unreadNotificationsCount > 0 && <span className="absolute top-1.5 right-1.5 w-2 h-2 bg-[#D84A5A] rounded-full ring-2 ring-white" />}
            </button>

            <div className="flex items-center gap-2 border-l border-slate-200/80 pl-3">
              <button
                onClick={() => { navigate('create_request'); }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#049460] hover:bg-[#078454] text-white font-bold rounded-lg text-xs transition shadow-md">
                <PlusCircle className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">+ Создать заявку</span>
              </button>
            </div>
          </div>
        </header>

        <main className="flex-grow p-4 sm:p-6 relative z-10">
          {error && (
            <div className="bg-[#D84A5A]/10 border border-[#D84A5A]/30 text-[#D84A5A] rounded-xl p-4 mb-6 flex gap-3 items-start">
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
              <div className="text-xs">
                <span className="font-bold">Проблема:</span> {error}.
                <button onClick={refresh} className="ml-3 underline font-bold">Повторить</button>
              </div>
            </div>
          )}

          {isLoading && requests.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-32 space-y-4">
              <div className="w-9 h-9 border-3 border-[#049460] border-t-transparent rounded-full animate-spin" />
              <p className="text-white text-xs font-semibold drop-shadow-md">Загрузка...</p>
            </div>
          ) : (
            <div>
              {view === 'home' && (
                <HomeView
                  requests={requests} archivedCount={archivedCount} hasData={hasData} globalSearch={globalSearch}
                  onSelectRequest={(id) => { navigate('details_request', id); }}
                  onNavigate={(v) => {
                    if (v === 'create') navigate('create_request');
                    else if (v === 'list') navigate('requests_all');
                    else if (v === 'archive') navigate(user.role === 'manager' ? 'requests_archive' : 'requests_all');
                    else navigate(v as View);
                  }}
                />
              )}
              {!hasData && (view === 'requests_all' || view === 'requests_mine' || view === 'requests_archive') && (
                <p className="rounded-xl bg-white p-4 text-sm">Список заявок пока недоступен.</p>
              )}
              {view === 'requests_all' && hasData && (
                <RequestList executors={executors} requests={requests}
                  onSelectRequest={(id) => { navigate('details_request', id); }}
                  onNavigateHome={() => navigate('home')} />
              )}
              {view === 'requests_mine' && hasData && (
                <RequestList onlyMine requests={requests.filter(r => user.role === 'executor' ? r.assignee_id === user.id : r.requester_email === user.email)}
                  onSelectRequest={(id) => { navigate('details_request', id); }}
                  onNavigateHome={() => navigate('home')} />
              )}
              {view === 'requests_archive' && user.role === 'manager' && hasData && (
                <ArchiveList requests={archivedRequests} isLoading={false}
                  onSelectRequest={(id) => { navigate('details_request', id, 'archive'); }}
                  onNavigateHome={() => navigate('home')} />
              )}
              {view === 'team' && user.role === 'manager' && (
                <div className="bg-white rounded-2xl p-6 shadow-md border border-slate-100">
                  <h3 className="text-base font-bold text-[#14213D] mb-2 uppercase tracking-wider flex items-center gap-2">
                    <Users className="w-5 h-5 text-[#049460]" />Инженерный состав
                  </h3>
                  <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mt-6">
                    {team.length === 0 && <p className="text-sm text-slate-500">{hasData ? 'Сотрудники не найдены' : 'Данные команды недоступны'}</p>}
                    {team.map(m => (
                      <div key={m.id} className="bg-[#F6F8FB]/50 border border-slate-100 rounded-xl p-4">
                        <div className="flex items-center gap-3">
                          <User className="w-7 h-7 text-[#049460]" aria-hidden="true" />
                          <div>
                            <h4 className="font-bold text-xs text-[#14213D]">{m.name}</h4>
                            <p className="text-[10px] text-slate-400">{m.role === 'manager' ? 'Руководитель' : 'Исполнитель'}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {view === 'analytics' && (
                <div className="bg-white rounded-2xl p-6 shadow-md border border-slate-100">
                  <h3 className="text-base font-bold text-[#14213D] mb-2 uppercase tracking-wider flex items-center gap-2">
                    <BarChart3 className="w-5 h-5 text-[#049460]" />Аналитика SLA
                  </h3>
                  <div className="p-4 bg-[#F6F8FB]/50 rounded-xl flex flex-col justify-center items-center h-64">
                    <Clock className="w-10 h-10 text-[#049460] mb-2" />
                    <span className="font-bold text-xs text-[#14213D]">Всего обработано: {hasData ? requests.length + archivedCount : '—'}</span>
                  </div>
                </div>
              )}
              {view === 'settings' && (
                <div className="bg-white rounded-2xl p-6 shadow-md border border-slate-100">
                  <h3 className="text-base font-bold text-[#14213D] mb-2 uppercase tracking-wider flex items-center gap-2">
                    <Settings className="w-5 h-5 text-[#049460]" />Настройки
                  </h3>
                  <div className="mt-4 text-xs space-y-2">
                    <div className="flex justify-between p-2 border-b border-slate-100"><span>СУБД:</span><span className="font-bold">JSON</span></div>
                    <div className="flex justify-between p-2 border-b border-slate-100"><span>Текущий пользователь:</span><span className="font-bold">{user.email}</span></div>
                    <div className="flex justify-between p-2"><span>Роль:</span><span className="font-bold">{roleLabel}</span></div>
                  </div>
                </div>
              )}
              {view === 'create_request' && (
                <CreateRequestForm onAddRequest={handleAddRequest}
                  onNavigateHome={() => navigate('home')}
                  onNavigateList={() => navigate('requests_all')} />
              )}
              {view === 'details_request' && !selectedRequest && (
                <p className="rounded-xl bg-white p-4 text-sm">
                  {hasData ? 'Заявка недоступна или больше не назначена вам.' : 'Не удалось загрузить заявку.'}{' '}
                  <button className="underline" onClick={() => navigate('requests_all')}>К списку заявок</button>
                </p>
              )}
              {((view === 'requests_archive' || view === 'team') && user.role !== 'manager') && (
                <p className="rounded-xl bg-white p-4 text-sm">Раздел доступен руководителю. <button className="underline" onClick={() => navigate('home')}>На главную</button></p>
              )}
              {view === 'details_request' && selectedRequest && (
                <div key={selectedRequest.id}><RequestDetails request={selectedRequest} executors={executors} canAssign={user.role === "manager"} readOnly={isArchivedDetails || user.role === 'requester'}
                  onUpdateStatusAndComment={handleUpdateStatusAndComment}
                  onBackToList={() => { navigate(isArchivedDetails && user.role === 'manager' ? 'requests_archive' : 'requests_all'); }} /></div>
              )}
            </div>
          )}
        </main>

        <footer className="py-4.5 relative z-10 text-center">
          <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-3 text-[10px] text-slate-400 font-semibold tracking-wide uppercase">
            <div className="flex items-center gap-2">
              <Server className="w-3.5 h-3.5 text-slate-500" />
              <span>БД: <code className="bg-slate-900 border border-slate-800 rounded px-1.5 py-0.5 text-[#049460] font-mono">data.sqlite</code></span>
            </div>
            <div>© {new Date().getFullYear()} Сервис заявок</div>
            <div className="flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
              <span>Онлайн</span>
            </div>
          </div>
        </footer>
      </div>

      <AnimatePresence>
        {isMobileMenuOpen && (
          <motion.div initial={{ opacity: 0, x: -100 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -100 }}
            className="fixed inset-y-0 left-0 w-[260px] bg-[#063D31] text-slate-300 z-50 flex flex-col justify-between shadow-2xl md:hidden">
            <div className="p-3 space-y-1 mt-4">
              <button onClick={() => { navigate('home'); setIsMobileMenuOpen(false); }} className="w-full flex items-center gap-3 px-3.5 py-2.5 text-xs text-slate-300 hover:bg-white/10 rounded-lg"><Home className="w-4 h-4" />Главная</button>
              <button onClick={() => { navigate('requests_all'); setIsMobileMenuOpen(false); }} className="w-full flex items-center gap-3 px-3.5 py-2.5 text-xs text-slate-300 hover:bg-white/10 rounded-lg"><List className="w-4 h-4" />Все заявки</button>
              <button onClick={() => { navigate('requests_mine'); setIsMobileMenuOpen(false); }} className="w-full flex items-center gap-3 px-3.5 py-2.5 text-xs text-slate-300 hover:bg-white/10 rounded-lg"><UserCheck className="w-4 h-4" />Мои заявки</button>
              {user.role === 'manager' && <button onClick={() => { navigate('requests_archive'); setIsMobileMenuOpen(false); }} className="w-full px-3.5 py-2.5 text-left text-xs rounded-lg hover:bg-white/10">Архив</button>}
              <button onClick={() => { handleLogout(); setIsMobileMenuOpen(false); }} className="w-full flex items-center gap-3 px-3.5 py-2.5 text-xs text-red-300 hover:bg-white/10 rounded-lg"><LogOut className="w-4 h-4" />Выйти</button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}