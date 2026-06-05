import MacroDonutChart from './MacroDonutChart.jsx';
import ChecklistGrid from './ChecklistGrid.jsx';
import CoachChat from './CoachChat.jsx';
import HealthBadge from './HealthBadge.jsx';

export default function UserDashboard({
  user,
  routine,
  onToggleItem,
  progressPercent,
  socket,
  clusterConnected,
  nodeId,
  onLogout,
}) {
  const targets = user.macroTargets || { calories: 2200, protein: 150, carbs: 250, fats: 70 };
  const consumed = user.macroConsumed || { calories: 0, protein: 0, carbs: 0, fats: 0 };

  return (
    <div className="min-h-screen pb-12">
      {/* Header */}
      <header className="sticky top-0 z-40 bg-obsidian-900/80 backdrop-blur-xl border-b border-white/5">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-bold">
              G<span className="text-neon-cyan">+</span>PRO
            </h1>
            <HealthBadge connected={clusterConnected} nodeId={nodeId} />
          </div>
          <div className="flex items-center gap-4">
            <span className="text-sm text-white/50 hidden sm:block">
              {user.displayName || user.email}
            </span>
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
        <div className="mb-8">
          <h2 className="text-2xl font-bold text-white">
            Good {getGreeting()}, <span className="text-neon-cyan">{user.displayName || 'Athlete'}</span>
          </h2>
          <p className="text-white/40 text-sm mt-1">Your premium fitness command center</p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-5 space-y-6">
            <MacroDonutChart targets={targets} consumed={consumed} />
            <CoachChat socket={socket} />
          </div>

          <div className="lg:col-span-7">
            <ChecklistGrid
              items={routine.items || []}
              onToggle={onToggleItem}
              progressPercent={progressPercent}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'morning';
  if (h < 17) return 'afternoon';
  return 'evening';
}
