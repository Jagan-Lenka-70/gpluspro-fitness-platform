import { io } from 'socket.io-client';
import { getToken } from './auth.js';

const GATEWAY_URL = import.meta.env.VITE_GATEWAY_URL 
  || (typeof window !== 'undefined' && window.location.hostname === 'localhost'
    ? 'http://localhost:4001'
    : `${window.location.protocol}//${window.location.hostname}:4001`);

let socket = null;

export function connectSocket() {
  const token = getToken();
  if (!token) return null;

  if (socket?.connected) return socket;

  socket = io(GATEWAY_URL, {
    auth: { token },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
  });

  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

export function getSocket() {
  return socket;
}
