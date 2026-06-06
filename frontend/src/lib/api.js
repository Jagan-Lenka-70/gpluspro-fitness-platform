import { getToken } from './auth.js';

const API_BASE = import.meta.env.VITE_API_URL 
  || (typeof window !== 'undefined' && window.location.hostname === 'localhost'
    ? 'http://localhost:4000'
    : `${window.location.protocol}//${window.location.hostname}:4000`);

async function request(path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token && { Authorization: `Bearer ${token}` }),
    ...options.headers,
  };

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || `Request failed: ${res.status}`);
  }
  return data;
}

export const api = {
  sendOTP: (identifier) =>
    request('/api/auth/send-otp', { method: 'POST', body: JSON.stringify({ identifier }) }),

  verifyOTP: (sessionId, otp, identifier) =>
    request('/api/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ sessionId, otp, identifier }),
    }),

  getProfile: () => request('/api/user/profile'),

  getRoutine: (date) => request(`/api/user/routine/${date}`),

  updateRoutine: (date, data) =>
    request(`/api/user/routine/${date}`, { method: 'PATCH', body: JSON.stringify(data) }),

  updateMacros: (macroConsumed) =>
    request('/api/user/macros', { method: 'PATCH', body: JSON.stringify({ macroConsumed }) }),

  getEvents: () => request('/api/user/events'),

  getClients: () => request('/api/coach/clients'),

  logMetric: (data) =>
    request('/api/coach/metrics', { method: 'POST', body: JSON.stringify(data) }),

  sendNotification: (data) =>
    request('/api/coach/notify', { method: 'POST', body: JSON.stringify(data) }),

  updateClientMacros: (clientId, macroTargets) =>
    request(`/api/coach/client/${clientId}/macros`, {
      method: 'PATCH',
      body: JSON.stringify({ macroTargets }),
    }),
};
