/**
 * Cluster Gateway health badge — neon "Connected" indicator.
 */
export default function HealthBadge({ connected, nodeId }) {
  return (
    <div
      className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold tracking-wide transition-all duration-500 ${
        connected
          ? 'bg-neon-green/10 border border-neon-green/30 text-neon-green animate-pulse-glow'
          : 'bg-obsidian-700 border border-white/10 text-white/40'
      }`}
    >
      <span
        className={`w-2 h-2 rounded-full ${
          connected ? 'bg-neon-green shadow-[0_0_8px_#39ff14]' : 'bg-white/30'
        }`}
      />
      {connected ? 'Connected to Cluster Gateway' : 'Reconnecting...'}
      {nodeId && connected && (
        <span className="text-white/30 font-mono text-[10px] ml-1">{nodeId}</span>
      )}
    </div>
  );
}
