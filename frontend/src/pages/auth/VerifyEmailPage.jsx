import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import api, { getError } from '../../api/client';

export default function VerifyEmailPage() {
  const [params] = useSearchParams();
  const [status, setStatus] = useState('Verifying your email address…');
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const token = params.get('token') || '';
  const verificationRequest = useRef({ token: '', promise: null });

  useEffect(() => {
    let alive = true;
    if (!token) {
      setStatus('This verification link is missing its token. Request a new verification email from the sign-in page.');
      setError(true);
      setBusy(false);
      return () => { alive = false; };
    }
    if (verificationRequest.current.token !== token || !verificationRequest.current.promise) {
      verificationRequest.current = { token, promise: api.post('/auth/verify-email', { token }) };
    }
    verificationRequest.current.promise
      .then(({ data }) => {
        if (!alive) return;
        setStatus(data.message || 'Email verified successfully. You can now sign in.');
        toast.success('Email verified');
      })
      .catch((err) => {
        if (!alive) return;
        setStatus(getError(err));
        setError(true);
      })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, [token]);

  return <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 dark:bg-slate-950">
    <div className="card w-full max-w-md space-y-4 text-center">
      <div className={`mx-auto flex h-12 w-12 items-center justify-center rounded-full ${error ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}`}>
        {busy ? <span className="h-6 w-6 animate-spin rounded-full border-2 border-current border-t-transparent" /> : error ? '!' : '✓'}
      </div>
      <h1 className="text-xl font-bold">{busy ? 'Verifying email' : error ? 'Email verification unsuccessful' : 'Email verified'}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-300">{status}</p>
      {!busy && <div className="flex flex-col gap-3">
        {error && <Link to="/login" className="btn-secondary w-full">Return to sign in and resend email</Link>}
        {!error && <Link to="/login" className="btn-primary w-full">Continue to sign in</Link>}
      </div>}
    </div>
  </div>;
}
