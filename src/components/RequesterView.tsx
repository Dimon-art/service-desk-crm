import React, { useRef, useState } from 'react';
import {
  CheckCircle,
  XCircle,
  AlertCircle,
  Inbox,
  Clock,
  MessageSquare,
  Loader2,
} from 'lucide-react';
import { SupportRequest } from '../types';
import { usePolling } from '../usePolling';
import { formatRequestDeadline, isRequestOverdue } from '../requestSla';
import { getStatusLabel } from '../statusLabels';

interface RequesterViewProps {
  requestId: number;
  accessToken: string;
}

export default function RequesterView({ requestId, accessToken }: RequesterViewProps) {
  const [request, setRequest] = useState<SupportRequest | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [success, setSuccess] = useState<{ status: SupportRequest['status']; message: string } | null>(null);

  const version = useRef(0);
  const sending = useRef(false);
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const conflict = Boolean(comment.trim() && draftVersion && request?.updated_at !== draftVersion);
  const refresh = usePolling(true, async signal => {
    if (sending.current) return;
    const revision = version.current;
    const current = () => !signal.aborted && version.current === revision;
    try {
      const response = await fetch(
        `/api/requests/${requestId}?accessToken=${encodeURIComponent(accessToken)}`,
        { signal, cache: 'no-store', credentials: 'omit' },
      );
      if (!current()) return;
      if (response.status === 403 || response.status === 404) {
        setRequest(null);
        setSuccess(null);
        throw new Error('Ссылка недействительна или заявка недоступна.');
      }
      if (!response.ok) throw new Error('Не удалось обновить заявку.');
      const data: SupportRequest = await response.json();
      if (current()) {
        setRequest(data);
        setSuccess(previous => previous?.status === data.status ? previous : null);
        setError(null);
      }
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : 'Ошибка загрузки заявки');
    } finally {
      if (current()) setIsLoading(false);
    }
  });

  const handleResponse = async (decision?: 'confirmed' | 'rejected') => {
    if (sending.current || !request || (!decision && (conflict || !comment.trim()))) return;
    sending.current = true;
    version.current++;
    setIsSubmitting(true);
    setError(null);
    setSuccess(null);

    try {
      const response = await fetch(`/api/requests/${requestId}/requester-response`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken, expectedUpdatedAt: request.updated_at, ...(decision ? { decision } : { comment }) }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Не удалось отправить ответ');
      }

      const updated: SupportRequest = await response.json();
      setRequest(updated);
      setComment('');
      setDraftVersion(null);
      const decisionMessages = {
        confirmed: 'Результат подтверждён. Руководитель закроет заявку.',
        rejected: 'Заявка возвращена в работу.',
      };
      setSuccess({
        status: updated.status,
        message: decision ? decisionMessages[decision] : 'Дополнительная информация отправлена.',
      });
    } catch (err: any) {
      setError(err.message || 'Ошибка отправки ответа');
    } finally {
      sending.current = false;
      version.current++;
      setIsSubmitting(false);
      refresh();
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#F6F8FB] flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-[#049460]" />
      </div>
    );
  }

  if (error && !request) {
    return (
      <div className="min-h-screen bg-[#F6F8FB] flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl p-8 max-w-md w-full text-center shadow-md">
          <AlertCircle className="w-10 h-10 text-[#D84A5A] mx-auto mb-4" />
          <h1 className="text-lg font-bold mb-2">Заявка недоступна</h1>
          <p className="text-sm text-slate-500">{error}</p>
          <a href="/" className="mt-3 inline-block underline">На главную</a>
        </div>
      </div>
    );
  }

  if (!request) return null;

  const needsInfo = request.status === 'need_info';

  return (
    <div className="min-h-screen bg-[#F6F8FB] text-[#14213D]">
      <header className="bg-white border-b px-6 py-4 shadow-sm">
        <div className="max-w-3xl mx-auto flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#049460] flex items-center justify-center text-white">
            <Inbox className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-sm font-bold">Сервис заявок</h1>
            <p className="text-[10px] text-slate-400 uppercase">Портал заявителя • #{request.id}</p>
          </div>
        </div>
        <a href="/" className="max-w-3xl mx-auto block mt-2 text-xs underline">На главную</a>
      </header>

      <main className="max-w-3xl mx-auto p-6 space-y-5">
        <div className="bg-white rounded-2xl p-6 shadow-md border space-y-4">
          <div className="flex justify-between gap-4">
            <h2 className="font-extrabold">{request.title}</h2>
            <span className="text-[10px] font-bold px-2 py-1 rounded bg-blue-50 text-blue-700 border">
              {getStatusLabel(request.status)}
            </span>
          </div>
          <p className="text-sm whitespace-pre-wrap break-words bg-slate-50 p-4 rounded-xl">{request.description}</p>
          {request.status === 'closed' && (
            <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-4 space-y-2">
              <div className="flex items-center gap-2 text-sm font-bold text-emerald-800">
                <CheckCircle className="w-4 h-4" />
                Заявка закрыта
              </div>
              <div className="text-sm font-semibold text-slate-700">Работа выполнена</div>
              <div className="text-sm text-slate-600">
                <span className="font-semibold">Что сделано:</span>{' '}
                {request.manager_comment || 'Работа по обращению выполнена.'}
              </div>
            </div>
          )}

          {request.status !== 'closed' && request.manager_comment && (
            <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 text-sm">
              <div className="flex items-center gap-2 text-[10px] font-bold text-slate-400 uppercase mb-2">
                <MessageSquare className="w-3.5 h-3.5" />
                {needsInfo ? 'Запрос дополнительной информации' : 'Комментарий сотрудника'}
              </div>
              {request.manager_comment}
            </div>
          )}
          {request.requester_comment && (
            <div className="bg-slate-50 border rounded-xl p-4 text-sm whitespace-pre-wrap break-words">
              <h3 className="font-bold mb-2">Ваш ответ</h3>
              {request.requester_comment}
            </div>
          )}
          <div className="flex items-center gap-2 text-sm">
            <Clock className="w-4 h-4 text-slate-400" />
            <span>Срок выполнения: {formatRequestDeadline(request.deadline_at)}</span>
            {isRequestOverdue(request) && <span className="font-semibold text-red-700">Просрочено</span>}
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Clock className="w-3.5 h-3.5" />
            Создана: {new Date(request.created_at).toLocaleString('ru-RU')}
          </div>
        </div>

        {error && (
          <div className="bg-red-50 text-red-700 rounded-xl p-4 text-sm">{error}</div>
        )}

        {success && success.status === request.status && (
          <div className="bg-emerald-50 text-emerald-800 rounded-xl p-4 text-sm flex gap-2">
            <CheckCircle className="w-4 h-4 shrink-0" />
            {success.message}
          </div>
        )}

        {request.status === 'awaiting_confirmation' && (
          <div className="bg-white rounded-2xl p-6 shadow-md border space-y-4">
            <h3 className="font-bold">Подтвердите результат работ</h3>
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleResponse('confirmed')}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-[#049460] text-white font-bold rounded-xl text-sm disabled:opacity-60"
              >
                <CheckCircle className="w-4 h-4" />
                Да, проблема решена
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleResponse('rejected')}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 border font-bold rounded-xl text-sm disabled:opacity-60"
              >
                <XCircle className="w-4 h-4 text-[#D84A5A]" />
                Нет, вернуть в работу
              </button>
            </div>
          </div>
        )}

        {needsInfo && (
          <div className="bg-white rounded-2xl p-6 shadow-md border space-y-4">
            <label htmlFor="requester-comment" className="block font-bold">Дополнительная информация</label>
            {conflict && (
              <p role="alert" className="text-sm text-amber-800">
                Заявка изменилась. Проверьте новый запрос.{' '}
                <button type="button" className="underline" onClick={() => setDraftVersion(request.updated_at)}>
                  Продолжить с этим черновиком
                </button>
              </p>
            )}
            <textarea
              id="requester-comment"
              rows={3}
              maxLength={5000}
              disabled={isSubmitting}
              value={comment}
              onChange={(e) => {
                if (!comment.trim()) setDraftVersion(request.updated_at);
                setComment(e.target.value);
              }}
              className="w-full px-4 py-3 bg-slate-50 border rounded-xl text-sm"
            />
            <button
              type="button"
              disabled={isSubmitting || !comment.trim() || conflict}
              onClick={() => handleResponse()}
              className="px-4 py-3 bg-[#049460] text-white font-bold rounded-xl text-sm disabled:opacity-60"
            >
              {isSubmitting ? 'Отправка…' : 'Отправить ответ'}
            </button>
          </div>
        )}
      </main>
    </div>
  );
}
