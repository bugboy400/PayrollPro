import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import api from '../api/client';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [permissions, setPermissions] = useState([]);
  const [permissionsLoading, setPermissionsLoading] = useState(false);

  const fetchPermissions = useCallback(async (currentUser) => {
    if (!currentUser?.id) {
      setPermissions([]);
      return [];
    }
    if (currentUser.role === 'ADMIN') {
      setPermissions(['*']);
      return ['*'];
    }
    setPermissionsLoading(true);
    try {
      const { data } = await api.get('/me/permissions');
      const next = Array.isArray(data.permissions) ? data.permissions : [];
      setPermissions(next);
      return next;
    } catch {
      setPermissions([]);
      return [];
    } finally {
      setPermissionsLoading(false);
    }
  }, []);

  const loadMe = useCallback(async () => {
    const token = localStorage.getItem('pp_token');
    if (!token) {
      setUser(null);
      setPermissions([]);
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get('/auth/me');
      setUser(data);
      localStorage.setItem('pp_user', JSON.stringify(data));
      await fetchPermissions(data);
    } catch {
      localStorage.removeItem('pp_token');
      localStorage.removeItem('pp_user');
      setUser(null);
      setPermissions([]);
    } finally {
      setLoading(false);
    }
  }, [fetchPermissions]);

  const refreshPermissions = useCallback(() => fetchPermissions(user), [fetchPermissions, user]);

  useEffect(() => {
    loadMe();
  }, [loadMe]);

  // Refresh on tab focus and periodically so administrator changes take effect
  // without requiring the user to sign out and back in.
  useEffect(() => {
    if (!user || user.role === 'ADMIN') return undefined;
    const refresh = () => {
      if (document.visibilityState === 'visible') refreshPermissions();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setInterval(refreshPermissions, 45000);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.clearInterval(timer);
    };
  }, [user, refreshPermissions]);

  const login = async (email, password) => {
    const { data } = await api.post('/auth/login', { email, password });
    localStorage.setItem('pp_token', data.token);
    if (data.user) localStorage.setItem('pp_user', JSON.stringify(data.user));
    setUser(data.user || data);
    await loadMe();
    return data;
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      // Local sign-out must still complete if the API is unavailable.
    }
    localStorage.removeItem('pp_token');
    localStorage.removeItem('pp_user');
    setUser(null);
    setPermissions([]);
  };

  const hasPermission = (code) => {
    if (!user || !code) return false;
    if (user.role === 'ADMIN' || permissions.includes('*')) return true;
    return permissions.includes(code);
  };

  const hasAnyPermission = (...codes) => codes.some((code) => hasPermission(code));
  const hasRole = (...roles) => !!user && roles.includes(user.role);

  return (
    <AuthContext.Provider value={{
      user, loading, permissions, permissionsLoading,
      login, logout, loadMe, refreshPermissions,
      hasPermission, hasAnyPermission, hasRole,
      isAuthenticated: !!user,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
