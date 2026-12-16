import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { ArrowLeft } from 'lucide-react';
import { formatNPR } from '../../lib/format';

export default function EmployeeDetailPage() {
  const { id } = useParams();
  const { hasPermission, hasRole } = useAuth();
  const canEdit = hasPermission('EMPLOYEE_EDIT');
  const canLinkAccount = hasRole('ADMIN', 'HR') && hasPermission('EMPLOYEE_EDIT');
  const canManageEmployment = hasRole('ADMIN', 'HR');
  const canViewMembershipIds = hasRole('ADMIN') || hasPermission('PAYROLL_CONFIG_VIEW');
  const [emp, setEmp] = useState(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({});
  const [branches, setBranches] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [designations, setDesignations] = useState([]);

  const load = () => {
    setLoading(true);
    api
      .get(`/employees/${id}`)
      .then(({ data }) => {
        setEmp(data);
        setForm({
          firstName: data.firstName || '',
          middleName: data.middleName || '',
          lastName: data.lastName || '',
          phone: data.phone || '',
          address: data.address || '',
          status: data.status || 'ACTIVE',
          branchId: data.branchId || data.branch?.id || '',
          departmentId: data.departmentId || data.department?.id || '',
          designationId: data.designationId || data.designation?.id || '',
        });
      })
      .catch((err) => toast.error(getError(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    if (canEdit) {
      Promise.all([api.get('/org/branches'), api.get('/org/departments'), api.get('/org/designations')]).then(
        ([b, d, des]) => {
          setBranches(Array.isArray(b.data) ? b.data : []);
          setDepartments(Array.isArray(d.data) ? d.data : []);
          setDesignations(Array.isArray(des.data) ? des.data : []);
        }
      );
    }
  }, [id]);

  const createAccount = async () => {
    try {
      const { data } = await api.post(`/employees/${id}/create-account`);
      toast.success(data.message || 'Employee account linked');
      if (data.account?.activationToken) {
        const activationUrl = `${window.location.origin}/reset-password?token=${data.account.activationToken}`;
        window.alert(`Employee ID: ${data.employeeCode}\n\nDevelopment activation link (email may also be sent):\n${activationUrl}`);
      }
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  const save = async (e) => {
    e.preventDefault();
    try {
      const { data } = await api.patch(`/employees/${id}`, {
        ...form,
        branchId: form.branchId ? Number(form.branchId) : null,
        departmentId: form.departmentId ? Number(form.departmentId) : null,
        designationId: form.designationId ? Number(form.designationId) : null,
      });
      setEmp(data);
      setEditing(false);
      toast.success('Employee updated');
      load();
    } catch (err) {
      toast.error(getError(err));
    }
  };

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-200 border-t-brand-600" />
      </div>
    );
  }
  if (!emp) return <div className="rounded-xl border bg-white p-6 text-center text-slate-500">Employee not found</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-4">
        <Link to="/employees" className="rounded-lg p-2 hover:bg-slate-100">
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="flex-1">
          <p className="font-mono text-xs text-brand-600">{emp.employeeCode} 🔒</p>
          <h1 className="text-2xl font-bold">
            {emp.firstName} {emp.middleName} {emp.lastName}
          </h1>
          <p className="text-sm text-slate-500">
            {emp.designation?.title} · {emp.department?.name}
          </p>
        </div>
        {canEdit && (
          <button type="button" className="btn-secondary" onClick={() => setEditing(!editing)}>
            {editing ? 'Cancel' : 'Edit'}
          </button>
        )}
        {canLinkAccount && !emp.user && (
          <button type="button" className="btn-primary" onClick={createAccount}>Create / link login</button>
        )}
      </div>

      {editing ? (
        <form onSubmit={save} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm grid gap-3 sm:grid-cols-2">
          <div><label className="label">First name</label><input className="input" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></div>
          <div><label className="label">Middle name</label><input className="input" value={form.middleName} onChange={(e) => setForm({ ...form, middleName: e.target.value })} /></div>
          <div><label className="label">Last name</label><input className="input" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></div>
          <div><label className="label">Phone</label><input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
          {canManageEmployment && (
            <div>
              <label className="label">Status</label>
              <select className="input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option value="ACTIVE">ACTIVE</option>
                <option value="INACTIVE">INACTIVE</option>
                <option value="TERMINATED">TERMINATED</option>
                <option value="ON_LEAVE">ON_LEAVE</option>
              </select>
            </div>
          )}
          <div className="sm:col-span-2"><label className="label">Address</label><input className="input" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} /></div>
          {canManageEmployment && <>
          <div>
            <label className="label">Branch</label>
            <select className="input" value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })}>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Department</label>
            <select className="input" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Designation</label>
            <select className="input" value={form.designationId} onChange={(e) => setForm({ ...form, designationId: e.target.value })}>
              {designations.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
            </select>
          </div>
          </>}
          <div className="sm:col-span-2">
            <button type="submit" className="btn-primary">Save changes</button>
          </div>
        </form>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-3">
            <h2 className="font-semibold">Personal</h2>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <dt className="text-slate-500">Email</dt><dd>{emp.email}</dd>
              <dt className="text-slate-500">Login account</dt><dd>{emp.user ? (emp.user.isActive ? 'Linked · Active' : 'Linked · Inactive') : 'Not linked'}</dd>
              <dt className="text-slate-500">Phone</dt><dd>{emp.phone || '—'}</dd>
              <dt className="text-slate-500">Status</dt>
              <dd><span className="badge bg-green-100 text-green-800">{emp.status}</span></dd>
              <dt className="text-slate-500">Joining</dt>
              <dd>{emp.joiningDate ? new Date(emp.joiningDate).toLocaleDateString() : '—'}</dd>
            </dl>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-3">
            <h2 className="font-semibold">Organization</h2>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <dt className="text-slate-500">Department</dt><dd>{emp.department?.name || '—'}</dd>
              <dt className="text-slate-500">Designation</dt><dd>{emp.designation?.title || '—'}</dd>
              <dt className="text-slate-500">Branch</dt><dd>{emp.branch?.name || '—'}</dd>
            </dl>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-3 lg:col-span-2">
            <div><h2 className="font-semibold">Statutory scheme assignments</h2><p className="text-xs text-slate-500">Applicability, independent review status and effective dates. Rejected/returned reasons remain visible to authorized employee-record viewers.</p></div>
            <div className="overflow-x-auto"><table className="w-full min-w-[680px] text-left text-sm"><thead className="border-b text-xs text-slate-500"><tr><th className="py-2">Scheme</th><th>Applicability</th><th>Review</th><th>Effective period</th><th>Membership ID</th><th>Review note</th></tr></thead><tbody>{(emp.statutoryEnrollments || []).map((row) => <tr key={row.id} className="border-b"><td className="py-2">{row.scheme}</td><td>{row.status}</td><td><span className={`inline-flex rounded-full px-2 py-1 text-xs font-medium ${row.reviewStatus === 'REJECTED' ? 'bg-rose-100 text-rose-800' : row.reviewStatus === 'RETURNED' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-700'}`}>{row.reviewStatus}</span></td><td>{new Date(row.effectiveFrom).toLocaleDateString()} – {row.effectiveTo ? new Date(row.effectiveTo).toLocaleDateString() : 'Open-ended'}</td><td>{canViewMembershipIds ? (row.externalId || '—') : 'Restricted'}</td><td className="max-w-xs text-xs text-slate-600">{row.reviewStatus === 'REJECTED' ? `Rejected: ${row.returnNotes || row.reason || 'No reviewer note supplied'}` : row.returnNotes || row.reason || '—'}</td></tr>)}{!(emp.statutoryEnrollments || []).length && <tr><td colSpan={6} className="py-4 text-center text-slate-400">No statutory scheme assignments recorded.</td></tr>}</tbody></table></div>
          </div>
          {emp.salary && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm space-y-3 lg:col-span-2">
              <h2 className="font-semibold">Salary structure</h2>
              <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
                <dt className="text-slate-500">Basic</dt><dd className="font-medium">{formatNPR(emp.salary.basicSalary)}</dd>
                <dt className="text-slate-500">Housing</dt><dd>{formatNPR(emp.salary.housingAllowance || 0)}</dd>
                <dt className="text-slate-500">Transport</dt><dd>{formatNPR(emp.salary.transportAllowance || 0)}</dd>
                <dt className="text-slate-500">Other</dt><dd>{formatNPR(emp.salary.otherAllowance || 0)}</dd>
              </dl>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
