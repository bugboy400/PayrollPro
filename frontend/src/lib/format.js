export function formatNPR(value, { currency = true, decimals = 2 } = {}) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return currency ? 'NPR 0.00' : '0.00';
  const formatted = new Intl.NumberFormat('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(amount);
  return currency ? `NPR ${formatted}` : formatted;
}

export function formatNepalNumber(value, decimals = 0) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return '0';
  return new Intl.NumberFormat('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(amount);
}

export const emailPattern = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,63}$/;
export const isValidEmail = (value) => {
  const email = String(value ?? '').trim().toLowerCase();
  const domain = email.split('@')[1] || '';
  const tld = domain.split('.').at(-1) || '';
  return email.length <= 254 && emailPattern.test(email) && !['comm','commm','con','cmo','nett','ogr','ocm'].includes(tld);
};
export const isValidNepalPhone = (value) => /^(?:\+?977)?9[678]\d{8}$/.test(String(value ?? '').replace(/[\s()-]/g, ''));
export const isValidNepalPan = (value) => /^\d{9}$/.test(String(value ?? '').trim());
