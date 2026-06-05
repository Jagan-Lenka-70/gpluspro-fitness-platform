import { useState } from 'react';
import HealthBadge from './HealthBadge.jsx';
import { api } from '../lib/api.js';

export default function CoachDashboard({
  user,
  clients,
  onRefreshClients,
  socket,
  clusterConnected,
  nodeId,
  onLogout,
}) {
  const [selectedClient, setSelectedClient] = useState(null);
  const [metricType, setMetricType] = useState('weight');
  const [metricValue, setMetricValue] = useState('');
  const [notifyMsg, setNotifyMsg] = useState('');
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState('');

  const handleLogMetric = async () => {
    if (!selectedClient || !metricValue) return;
    setLoading(true);
    try {
      await api.logMetric({
        clientId: selectedClient._id || selectedClient.id,
        metricType,
        value: metricValue,
        notes: '',
      });
      setFeedback('Metric logged & queued for persistence');
      setMetricValue('');
      setTimeout(() => setFeedback(''), 3000);
    } catch (err) {
      setFeedback(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleNotify = async () => {
    if (!selectedClient || !notifyMsg) return;
    setLoading(true);
    try {
      await api.sendNotification({
        clientId: selectedClient._id || selectedClient.id,
        message: notifyMsg,
        eventType: 'custom',
      });
      setFeedback('Live notification broadcast to client');
      setNotifyMsg('');
      setTimeout(() => setFeedback(''), 3000);
    } catch (err) {
      setFeedback(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen pb-12">
      <header className="sticky top-0 z-40 bg-obsidian-900/80 backdrop-blur-xl border-b border-white/5">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-bold">
              G<span className="text-neon-cyan">+</span>PRO
              <span className="text-neon-coral text-xs ml-2 font-semibold tracking-widest">COACH</span>
            </h1>
            <HealthBadge connected={clusterConnected} nodeId={nodeId} />
          </div>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={onRefreshClients}
              className="text-xs text-neon-cyan hover:underline uppercase tracking-wider"
            >
              Refresh
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="text-xs text-white/40 hover:text-neon-coral transition-colors uppercase tracking-wider"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8">
        <h2 className="text-2xl font-bold text-white mb-2">Coach Control Matrix</h2>
        <p className="text-white/40 text-sm mb-8">Manage clients, log metrics, and trigger live notifications</p>

        {feedback && (
          <div className="mb-6 px-4 py-3 rounded-xl bg-neon-cyan/10 border border-neon-cyan/20 text-neon-cyan text-sm animate-fade-in">
            {feedback}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Client list */}
          <div className="lg:col-span-4 elevation-card">
            <h3 className="text-sm font-semibold tracking-widest text-white/50 uppercase mb-4">
              Clients ({clients.length})
            </h3>
            <div className="space-y-2 max-h-[500px] overflow-y-auto scrollbar-thin">
              {clients.map((client) => (
                <button
                  key={client._id || client.id}
                  type="button"
                  onClick={() => setSelectedClient(client)}
                  className={`w-full text-left p-4 rounded-xl border transition-all ${
                    selectedClient?._id === client._id || selectedClient?.id === client.id
                      ? 'bg-neon-cyan/10 border-neon-cyan/30'
                      : 'bg-obsidian-700/50 border-white/5 hover:border-white/15'
                  }`}
                >
                  <p className="font-medium text-white text-sm">{client.displayName || client.email}</p>
                  <p className="text-white/30 text-xs mt-1">{client.email}</p>
                  <div className="flex gap-3 mt-2 text-[10px] text-white/40">
                    <span>P: {client.macroConsumed?.protein || 0}/{client.macroTargets?.protein || 150}g</span>
                    <span>C: {client.macroConsumed?.carbs || 0}/{client.macroTargets?.carbs || 250}g</span>
                  </div>
                </button>
              ))}
              {!clients.length && (
                <p className="text-white/30 text-sm text-center py-8">No clients yet</p>
              )}
            </div>
          </div>

          {/* Coach actions */}
          <div className="lg:col-span-8 space-y-6">
            {selectedClient ? (
              <>
                <div className="elevation-card">
                  <h3 className="text-lg font-bold text-white mb-1">
                    {selectedClient.displayName || selectedClient.email}
                  </h3>
                  <p className="text-white/40 text-sm mb-6">Macro Profile Analysis</p>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {[
                      { label: 'Calories', key: 'calories', unit: 'kcal', color: '#00e5ff' },
                      { label: 'Protein', key: 'protein', unit: 'g', color: '#3d8bff' },
                      { label: 'Carbs', key: 'carbs', unit: 'g', color: '#ffe566' },
                      { label: 'Fats', key: 'fats', unit: 'g', color: '#ff6b6b' },
                    ].map((m) => (
                      <div key={m.key} className="bg-obsidian-700 rounded-xl p-4 border border-white/5">
                        <p className="text-[10px] text-white/40 uppercase tracking-wider">{m.label}</p>
                        <p className="text-xl font-bold mt-1" style={{ color: m.color }}>
                          {selectedClient.macroConsumed?.[m.key] || 0}
                          <span className="text-white/30 text-sm font-normal">
                            /{selectedClient.macroTargets?.[m.key] || 0}{m.unit}
                          </span>
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="elevation-card">
                  <h3 className="text-sm font-semibold tracking-widest text-white/50 uppercase mb-4">
                    Log Client Metric
                  </h3>
                  <div className="flex flex-wrap gap-3">
                    <select
                      value={metricType}
                      onChange={(e) => setMetricType(e.target.value)}
                      className="bg-obsidian-700 border border-white/10 rounded-xl px-4 py-3 text-sm text-white focus:outline-none"
                    >
                      <option value="weight">Weight</option>
                      <option value="body_fat">Body Fat %</option>
                      <option value="workout_log">Workout Log</option>
                      <option value="macro_adjustment">Macro Adjustment</option>
                      <option value="note">Note</option>
                    </select>
                    <input
                      type="text"
                      value={metricValue}
                      onChange={(e) => setMetricValue(e.target.value)}
                      placeholder="Value"
                      className="flex-1 min-w-[120px] bg-obsidian-700 border border-white/10 rounded-xl px-4 py-3 text-sm text-white placeholder-white/30 focus:outline-none focus:border-neon-cyan/40"
                    />
                    <button
                      type="button"
                      onClick={handleLogMetric}
                      disabled={loading}
                      className="px-6 py-3 rounded-xl bg-neon-cyan/20 text-neon-cyan font-bold text-xs tracking-wider hover:bg-neon-cyan/30 disabled:opacity-30"
                    >
                      LOG METRIC
                    </button>
                  </div>
                </div>

                <div className="elevation-card">
                  <h3 className="text-sm font-semibold tracking-widest text-white/50 uppercase mb-4">
                    Live System Notification
                  </h3>
                  <div className="flex gap-3">
                    <input
                      type="text"
                      value={notifyMsg}
                      onChange={(e) => setNotifyMsg(e.target.value)}
                      placeholder="Notification message for client..."
                      className="flex-1 bg-obsidian-700 border border-white/10 rounded-xl px-4 py-3 text-sm text-white placeholder-white/30 focus:outline-none focus:border-neon-coral/40"
                    />
                    <button
                      type="button"
                      onClick={handleNotify}
                      disabled={loading}
                      className="px-6 py-3 rounded-xl bg-neon-coral/20 text-neon-coral font-bold text-xs tracking-wider hover:bg-neon-coral/30 disabled:opacity-30"
                    >
                      BROADCAST
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="elevation-card flex items-center justify-center h-64">
                <p className="text-white/30 text-sm">Select a client to begin</p>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
