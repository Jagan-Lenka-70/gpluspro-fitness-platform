/**
 * Real-time alarm toast popups from Redis Pub/Sub events.
 */
import { useEffect, useState } from 'react';

const EVENT_ICONS = {
  gym_time: '🏋️',
  supplement: '💊',
  breakfast: '🍳',
  lunch: '🥗',
  dinner: '🍽️',
  custom: '🔔',
};

export default function EventToasts({ socket }) {
  const [toasts, setToasts] = useState([]);

  useEffect(() => {
    if (!socket) return;

    const onAlarm = (payload) => {
      const id = `${Date.now()}-${Math.random()}`;
      setToasts((prev) => [...prev.slice(-4), { id, ...payload }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 5000);
    };

    socket.on('alarm:trigger', onAlarm);
    return () => socket.off('alarm:trigger', onAlarm);
  }, [socket]);

  if (!toasts.length) return null;

  return (
    <div className="fixed top-4 right-4 z-50 flex flex-col gap-3 max-w-sm">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="glass-card border-neon-cyan/20 p-4 animate-slide-up shadow-glow flex items-start gap-3"
        >
          <span className="text-2xl">{EVENT_ICONS[toast.eventType] || '🔔'}</span>
          <div>
            <p className="font-semibold text-sm text-white">{toast.label}</p>
            <p className="text-white/40 text-xs mt-0.5">
              {new Date(toast.timestamp).toLocaleTimeString()}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}
