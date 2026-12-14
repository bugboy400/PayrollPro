import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';

export default function PerformancePage() {
  const { hasPermission } = useAuth();
  const canManage = hasPermission('PERFORMANCE_MANAGE');
  const [cycles, setCycles] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [me, setMe] = useState(null);
  const [loading, setLoading] = useState(true);
  const [cycleForm, setCycleForm] = useState({ name: '', year: new Date().getFullYear(), startDate: '', endDate: '' });
  const [goalForm, setGoalForm] = useState({ cycleId: '', employeeId: '', title: '', description: '', weight: 100, target: '' });
  const [reviewForm, setReviewForm] = useState({ cycleId: '', selfRating: '', selfComment: '' });
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [c, m] = await Promise.all([api.get('/performance/cycles'), api.get('/performance/me')]);
      setCycles(Array.isArray(c.data) ? c.data : []);
      setMe(m.data);
      if (canManage) {
        const { data } = await api.get('/employees');
        setEmployees(Array.isArray(data) ? data : []);
      }
    } catch (err) {
      toast.error(getError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [canManage]);

  const createCycle = async (e) => {
    e.preventDefault(); setSaving(true);
    try {
      await api.post('/performance/cycles', { ...cycleForm, year: Number(cycleForm.year) });
      toast.success('Performance cycle created');
      setCycleForm({ name: '', year: new Date().getFullYear(), startDate: '', endDate: '' });
      await load();
    } catch (err) { toast.error(getError(err)); }
    finally { setSaving(false); }
  };

  const createGoal = async (e) => {
    e.preventDefault(); setSaving(true);
    try {
      await api.post('/performance/goals', {
        ...goalForm, cycleId: Number(goalForm.cycleId), employeeId: Number(goalForm.employeeId),
        weight: Number(goalForm.weight), target: goalForm.target === '' ? undefined : Number(goalForm.target),
      });
      toast.success('Performance goal created');
      setGoalForm({ cycleId: '', employeeId: '', title: '', description: '', weight: 100, target: '' });
      await load();
    } catch (err) { toast.error(getError(err)); }
    finally { setSaving(false); }
  };

  const saveReview = async (e) => {
    e.preventDefault();
    if (!reviewForm.cycleId) return toast.error('Select a performance cycle');
    setSaving(true);
    try {
      await api.post('/performance/reviews', {
        cycleId: Number(reviewForm.cycleId),
        selfRating: reviewForm.selfRating === '' ? undefined : Number(reviewForm.selfRating),
        selfComment: reviewForm.selfComment,
      });
      toast.success('Self-review saved');
      setReviewForm({ cycleId: '', selfRating: '', selfComment: '' });
      await load();
    } catch (err) { toast.error(getError(err)); }
    finally { setSaving(false); }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Performance</h1>
        <p className="text-sm text-slate-500">Cycles, goals and employee reviews</p>
      </div>

      {canManage && (
        <div className="grid gap-4 xl:grid-cols-2">
          <form onSubmit={createCycle} className="card space-y-3">
            <h2 className="font-semibold">Create performance cycle</h2>
            <input className="input" placeholder="Cycle name" required value={cycleForm.name} onChange={(e) => setCycleForm({ ...cycleForm, name: e.target.value })} />
            <div className="grid grid-cols-3 gap-2">
              <input className="input" type="number" required value={cycleForm.year} onChange={(e) => setCycleForm({ ...cycleForm, year: e.target.value })} />
              <input className="input" type="date" required value={cycleForm.startDate} onChange={(e) => setCycleForm({ ...cycleForm, startDate: e.target.value })} />
              <input className="input" type="date" required value={cycleForm.endDate} onChange={(e) => setCycleForm({ ...cycleForm, endDate: e.target.value })} />
            </div>
            <button className="btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Create cycle'}</button>
          </form>

          <form onSubmit={createGoal} className="card space-y-3">
            <h2 className="font-semibold">Assign performance goal</h2>
            <select className="input" required value={goalForm.cycleId} onChange={(e) => setGoalForm({ ...goalForm, cycleId: e.target.value })}>
              <option value="">Select cycle</option>{cycles.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.year})</option>)}
            </select>
            <select className="input" required value={goalForm.employeeId} onChange={(e) => setGoalForm({ ...goalForm, employeeId: e.target.value })}>
              <option value="">Select employee</option>{employees.map((e) => <option key={e.id} value={e.id}>{e.employeeCode} — {e.firstName} {e.lastName}</option>)}
            </select>
            <input className="input" placeholder="Goal title" required value={goalForm.title} onChange={(e) => setGoalForm({ ...goalForm, title: e.target.value })} />
            <textarea className="input" placeholder="Description" value={goalForm.description} onChange={(e) => setGoalForm({ ...goalForm, description: e.target.value })} />
            <div className="grid grid-cols-2 gap-2">
              <input className="input" type="number" min="1" max="100" placeholder="Weight (%)" required value={goalForm.weight} onChange={(e) => setGoalForm({ ...goalForm, weight: e.target.value })} />
              <input className="input" type="number" step="0.01" placeholder="Target (optional)" value={goalForm.target} onChange={(e) => setGoalForm({ ...goalForm, target: e.target.value })} />
            </div>
            <button className="btn-primary" disabled={saving || !cycles.length || !employees.length}>{saving ? 'Saving…' : 'Assign goal'}</button>
          </form>
        </div>
      )}

      {loading ? <p className="text-slate-400">Loading…</p> : (
        <>
          <div className="card">
            <h2 className="font-semibold">Performance cycles</h2>
            {cycles.length === 0 ? <p className="mt-2 text-sm text-slate-400">No cycles yet</p> : (
              <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
                {cycles.map((c) => <li key={c.id} className="flex justify-between py-2 text-sm"><span>{c.name} ({c.year})</span><span className="text-slate-500">{c._count?.goals ?? 0} goals · {c._count?.reviews ?? 0} reviews · {c.status}</span></li>)}
              </ul>
            )}
          </div>

          {me && (
            <div className="card space-y-3">
              <h2 className="font-semibold">My performance</h2>
              <p className="text-sm text-slate-500">Goals: {me.goals?.length ?? 0} · Reviews: {me.reviews?.length ?? 0}{me.average != null && ` · Average score: ${me.average}`}</p>
              <form onSubmit={saveReview} className="space-y-3 border-t border-slate-100 pt-4">
                <h3 className="text-sm font-semibold">Submit self-review</h3>
                <select className="input max-w-md" value={reviewForm.cycleId} onChange={(e) => setReviewForm({ ...reviewForm, cycleId: e.target.value })}>
                  <option value="">Select cycle</option>{cycles.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.year})</option>)}
                </select>
                <input className="input max-w-xs" type="number" min="1" max="5" step="0.5" placeholder="Self rating (1–5)" value={reviewForm.selfRating} onChange={(e) => setReviewForm({ ...reviewForm, selfRating: e.target.value })} />
                <textarea className="input" placeholder="Your self-review comments" value={reviewForm.selfComment} onChange={(e) => setReviewForm({ ...reviewForm, selfComment: e.target.value })} />
                <button className="btn-primary" disabled={saving || !cycles.length}>{saving ? 'Saving…' : 'Save self-review'}</button>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  );
}
