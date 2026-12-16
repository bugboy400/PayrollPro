import axios from 'axios';

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  timeout: 30000,
});

// React StrictMode and concurrent page widgets can request the same resource
// during the same render cycle. Share only in-flight JSON GETs; never cache data.
const pendingGets = new Map();
const originalGet = api.get.bind(api);
api.get = (url, config = {}) => {
  if (config.signal || config.responseType || config.dedupe === false) {
    return originalGet(url, config);
  }
  const token = localStorage.getItem('pp_token') || '';
  const key = JSON.stringify([url, config.params || null, token]);
  const existing = pendingGets.get(key);
  if (existing) return existing;
  const request = originalGet(url, config);
  const shared = request.finally(() => {
    if (pendingGets.get(key) === shared) pendingGets.delete(key);
  });
  pendingGets.set(key, shared);
  return shared;
};

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('pp_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem('pp_token');
      localStorage.removeItem('pp_user');
      if (!window.location.pathname.startsWith('/login') && !window.location.pathname.startsWith('/setup')) {
        window.location.href = '/login';
      }
    }
    return Promise.reject(err);
  }
);

export default api;

export const getError = (err) =>
  err?.response?.data?.error ||
  err?.response?.data?.message ||
  (Array.isArray(err?.response?.data?.errors) && err.response.data.errors[0]) ||
  err?.message ||
  'Something went wrong';
