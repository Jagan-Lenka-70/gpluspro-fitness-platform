/**
 * G+PRO Fitness Platform — Core Application
 * Auth gate, role-based routing, real-time socket sync, dashboard orchestration.
 */
import { useState, useEffect, useCallback } from 'react';
import LoginModal from './components/LoginModal.jsx';
import UserDashboard from './components/UserDashboard.jsx';
import CoachDashboard from './components/CoachDashboard.jsx';
import EventToasts from './components/EventToasts.jsx';
import { isAuthenticated, getUser, clearAuth, setAuth } from './lib/auth.js';
import { connectSocket, disconnectSocket, getSocket } from './lib/socket.js';
import { api } from './lib/api.js';

const DEFAULT_CHECKLIST = [
  { id: 'w1', label: 'Strength Training', category: 'workout', subCategory: 'strength', completed: false },
  { id: 'w2', label: 'Cardio Session', category: 'workout', subCategory: 'cardio', completed: false },
  { id: 'w3', label: 'Yoga Flow', category: 'workout', subCategory: 'yoga', completed: false },
  { id: 's1', label: 'Whey Protein', category: 'supplement', subCategory: 'morning', completed: false },
  { id: 's2', label: 'Creatine', category: 'supplement', subCategory: 'pre-workout', completed: false },
  { id: 's3', label: 'Omega-3', category: 'supplement', subCategory: 'evening', completed: false },
  { id: 'm1', label: 'Breakfast', category: 'meal', subCategory: 'breakfast', completed: false },
  { id: 'm2', label: 'Lunch', category: 'meal', subCategory: 'lunch', completed: false },
  { id: 'm3', label: 'Dinner', category: 'meal', subCategory: 'dinner', completed: false },
];

function todayKey() {
  return new Date().toISOString().split('T')[0];
}

function calcProgress(items) {
  if (!items.length) return 0;
  const done = items.filter((i) => i.completed).length;
  return Math.round((done / items.length) * 100);
}

function calcMacroDelta(item) {
  const deltas = {
    w1: { calories: 120, protein: 8, carbs: 5, fats: 3 },
    w2: { calories: 200, protein: 2, carbs: 15, fats: 5 },
    w3: { calories: 80, protein: 3, carbs: 8, fats: 2 },
    s1: { calories: 120, protein: 25, carbs: 3, fats: 1 },
    s2: { calories: 0, protein: 0, carbs: 0, fats: 0 },
    s3: { calories: 40, protein: 0, carbs: 0, fats: 4 },
    m1: { calories: 450, protein: 25, carbs: 50, fats: 15 },
    m2: { calories: 600, protein: 35, carbs: 65, fats: 20 },
    m3: { calories: 500, protein: 30, carbs: 45, fats: 18 },
  };
  return deltas[item.id] || { calories: 50, protein: 5, carbs: 10, fats: 3 };
}

export default function App() {
  const [authed, setAuthed] = useState(isAuthenticated());
  const [user, setUser] = useState(getUser());
  const [routine, setRoutine] = useState({ items: DEFAULT_CHECKLIST, progressPercent: 0 });
  const [clients, setClients] = useState([]);
  const [socket, setSocket] = useState(null);
  const [clusterConnected, setClusterConnected] = useState(false);
  const [nodeId, setNodeId] = useState(null);

  const loadRoutine = useCallback(async () => {
    try {
      const data = await api.getRoutine(todayKey());
      setRoutine({
        items: data.items?.length ? data.items : DEFAULT_CHECKLIST,
        progressPercent: data.progressPercent ?? calcProgress(data.items || DEFAULT_CHECKLIST),
      });
    } catch {
      setRoutine({ items: DEFAULT_CHECKLIST, progressPercent: 0 });
    }
  }, []);

  const loadClients = useCallback(async () => {
    try {
      const data = await api.getClients();
      setClients(data);
    } catch {
      setClients([]);
    }
  }, []);

  const initSocket = useCallback(() => {
    const s = connectSocket();
    if (!s) return;

    s.on('connect', () => setClusterConnected(true));
    s.on('disconnect', () => setClusterConnected(false));
    s.on('cluster:status', (data) => setNodeId(data.nodeId));
    s.on('routine:sync', (data) => {
      if (data.items) setRoutine(data);
    });
    s.on('macro:sync', (data) => {
      if (data.macroConsumed) {
        setUser((prev) => ({ ...prev, macroConsumed: data.macroConsumed }));
      }
    });

    setSocket(s);
  }, []);

  useEffect(() => {
    if (!authed || !user) return;

    if (user.role !== 'guest') {
      initSocket();
      loadRoutine();
    }

    if (user.role === 'coach') {
      loadClients();
    }

    return () => disconnectSocket();
  }, [authed, user?.role, initSocket, loadRoutine, loadClients]);

  const handleAuthenticated = (authUser) => {
    setUser(authUser);
    setAuthed(true);
  };

  const handleLogout = () => {
    clearAuth();
    disconnectSocket();
    setAuthed(false);
    setUser(null);
    setSocket(null);
    setClusterConnected(false);
  };

  const handleToggleItem = async (itemId) => {
    if (user?.role === 'guest') return; // read-only demo
    const items = routine.items.map((item) => {
      if (item.id !== itemId) return item;
      const completed = !item.completed;
      return { ...item, completed, completedAt: completed ? new Date().toISOString() : null };
    });

    const progressPercent = calcProgress(items);
    setRoutine({ items, progressPercent });

    const toggled = items.find((i) => i.id === itemId);
    if (toggled?.completed) {
      const delta = calcMacroDelta(toggled);
      const macroConsumed = {
        calories: (user.macroConsumed?.calories || 0) + delta.calories,
        protein: (user.macroConsumed?.protein || 0) + delta.protein,
        carbs: (user.macroConsumed?.carbs || 0) + delta.carbs,
        fats: (user.macroConsumed?.fats || 0) + delta.fats,
      };
      const updatedUser = { ...user, macroConsumed };
      setUser(updatedUser);
      setAuth(localStorage.getItem('gpluspro_token'), updatedUser);

      api.updateMacros(macroConsumed).catch(() => {});
      getSocket()?.emit('macro:update', { macroConsumed });
    } else if (toggled && !toggled.completed) {
      const delta = calcMacroDelta(toggled);
      const macroConsumed = {
        calories: Math.max(0, (user.macroConsumed?.calories || 0) - delta.calories),
        protein: Math.max(0, (user.macroConsumed?.protein || 0) - delta.protein),
        carbs: Math.max(0, (user.macroConsumed?.carbs || 0) - delta.carbs),
        fats: Math.max(0, (user.macroConsumed?.fats || 0) - delta.fats),
      };
      const updatedUser = { ...user, macroConsumed };
      setUser(updatedUser);
      setAuth(localStorage.getItem('gpluspro_token'), updatedUser);
      api.updateMacros(macroConsumed).catch(() => {});
    }

    api.updateRoutine(todayKey(), { items, progressPercent }).catch(() => {});
    getSocket()?.emit('routine:update', { items, progressPercent });
  };

  if (!authed) {
    return <LoginModal onAuthenticated={handleAuthenticated} />;
  }

  return (
    <>
      <EventToasts socket={socket} />

      {user.role === 'coach' ? (
        <CoachDashboard
          user={user}
          clients={clients}
          onRefreshClients={loadClients}
          socket={socket}
          clusterConnected={clusterConnected}
          nodeId={nodeId}
          onLogout={handleLogout}
        />
      ) : (
        <UserDashboard
          user={user}
          routine={routine}
          onToggleItem={handleToggleItem}
          progressPercent={routine.progressPercent}
          socket={socket}
          clusterConnected={clusterConnected}
          nodeId={nodeId}
          onLogout={handleLogout}
        />
      )}
    </>
  );
}
