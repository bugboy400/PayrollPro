import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bell, CheckCheck, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useNavigate } from 'react-router-dom';
import { getNotificationDestination } from '../../lib/notificationNavigation';
import { useAuth } from '../../contexts/AuthContext';

const FILTERS = [
  { value: 'ALL', label: 'All' },
  { value: 'UNREAD', label: 'Unread' },
  { value: 'READ', label: 'Read' },
];

export default function NotificationsPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [filter, setFilter] = useState('ALL');

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    try {
      const { data } = await api.get('/notifications');
      const notifications = Array.isArray(data) ? data : [];
      // Legacy action-confirmation rows are not user notifications.
      setRows(notifications.filter((n) => String(n.title || '').trim().toLowerCase() !== 'all notifications marked as read'));
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(); window.dispatchEvent(new Event('payrollpro:notifications-changed')); }, [load]);

  const unreadCount = useMemo(() => rows.filter((n) => !n.isRead).length, [rows]);
  const filteredRows = useMemo(() => rows.filter((n) => (
    filter === 'UNREAD' ? !n.isRead : filter === 'READ' ? n.isRead : true
  )), [rows, filter]);

  const markRead = async (id) => {
    try {
      await api.patch(`/notifications/${id}/read`);
      setRows((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
      window.dispatchEvent(new Event('payrollpro:notifications-changed'));
      return true;
    } catch (err) {
      toast.error(getError(err));
      return false;
    }
  };

  const openNotification = async (notification) => {
    if (!notification.isRead) {
      const updated = await markRead(notification.id);
      if (!updated) return;
    }
    navigate(getNotificationDestination(notification, user?.role));
  };

  const markAllRead = async () => {
    if (!unreadCount || markingAll) return;
    setMarkingAll(true);
    try {
      await api.patch('/notifications/read-all');
      setRows((prev) => prev.map((n) => ({ ...n, isRead: true })));
      window.dispatchEvent(new Event('payrollpro:notifications-changed'));
      toast.success('All notifications marked as read');
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setMarkingAll(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Bell className="h-6 w-6 text-brand-600" />
            <h1 className="text-2xl font-bold">Notifications</h1>
          </div>
          <p className="mt-1 text-sm text-slate-500">System and security alerts · {unreadCount} unread</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary inline-flex items-center gap-2" onClick={() => load({ quiet: true })} disabled={refreshing || loading}>
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} /> Refresh
          </button>
          <button type="button" className="btn-primary inline-flex items-center gap-2" onClick={markAllRead} disabled={!unreadCount || markingAll}>
            <CheckCheck className="h-4 w-4" /> {markingAll ? 'Marking…' : 'Mark all as read'}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Notification filters">
        {FILTERS.map((item) => (
          <button key={item.value} type="button" role="tab" aria-selected={filter === item.value}
            onClick={() => setFilter(item.value)}
            className={`rounded-lg px-4 py-2 text-sm font-medium transition ${filter === item.value ? 'bg-brand-600 text-white' : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'}`}>
            {item.label}{item.value === 'UNREAD' ? ` (${unreadCount})` : ''}
          </button>
        ))}
      </div>

      <div className="card divide-y divide-slate-100 p-0 dark:divide-slate-800">
        {loading ? (
          <p className="p-6 text-slate-400">Loading notifications…</p>
        ) : filteredRows.length === 0 ? (
          <div className="p-10 text-center">
            <Bell className="mx-auto h-8 w-8 text-slate-300" />
            <p className="mt-3 font-medium text-slate-600 dark:text-slate-300">{filter === 'UNREAD' ? 'You are all caught up' : filter === 'READ' ? 'No read notifications' : 'No notifications yet'}</p>
            <p className="mt-1 text-sm text-slate-400">New system updates and alerts will appear here.</p>
          </div>
        ) : filteredRows.map((n) => (
          <div key={n.id} className={`flex items-start justify-between gap-4 px-5 py-4 ${!n.isRead ? 'bg-brand-50/50 dark:bg-brand-950/20' : ''}`}>
            <button type="button" onClick={() => openNotification(n)} className="min-w-0 flex-1 text-left">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">{n.title}</p>
                {!n.isRead && <span className="rounded-full bg-brand-100 px-2 py-0.5 text-[10px] font-semibold uppercase text-brand-700 dark:bg-brand-900/50 dark:text-brand-300">Unread</span>}
              </div>
              <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-300">{n.message}</p>
              <p className="mt-1 text-xs text-slate-400">{n.createdAt ? new Date(n.createdAt).toLocaleString() : ''} · {n.type} · Open</p>
            </button>
            {!n.isRead && <button type="button" className="btn-ghost shrink-0 text-xs" onClick={() => markRead(n.id)}>Mark read</button>}
          </div>
        ))}
      </div>
    </div>
  );
}
