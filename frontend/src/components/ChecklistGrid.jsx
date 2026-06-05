/**
 * Daily Routine Checklist Grid — workout formats & supplement timelines.
 */
const CATEGORY_META = {
  workout: { title: 'Workout Formats', icon: '⚡', color: '#00e5ff' },
  supplement: { title: 'Supplement Timeline', icon: '💊', color: '#ffe566' },
  meal: { title: 'Meal Tracker', icon: '🍽️', color: '#ff6b6b' },
};

export default function ChecklistGrid({ items, onToggle, progressPercent }) {
  const grouped = items.reduce((acc, item) => {
    if (!acc[item.category]) acc[item.category] = [];
    acc[item.category].push(item);
    return acc;
  }, {});

  return (
    <div className="space-y-5">
      {/* Main progress tracker bar */}
      <div className="elevation-card">
        <div className="flex justify-between items-center mb-3">
          <span className="text-sm font-semibold text-white/70">Daily Progress</span>
          <span className="text-neon-cyan font-bold text-lg">{progressPercent}%</span>
        </div>
        <div className="progress-bar-track">
          <div
            className="progress-bar-fill"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      </div>

      {/* Category grids */}
      {Object.entries(CATEGORY_META).map(([category, meta]) => {
        const categoryItems = grouped[category] || [];
        if (!categoryItems.length) return null;

        return (
          <div key={category} className="elevation-card">
            <div className="flex items-center gap-2 mb-4">
              <span className="text-lg">{meta.icon}</span>
              <h3
                className="text-sm font-semibold tracking-widest uppercase"
                style={{ color: meta.color }}
              >
                {meta.title}
              </h3>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {categoryItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onToggle(item.id)}
                  className={`group relative p-4 rounded-xl border text-left transition-all duration-300 ${
                    item.completed
                      ? 'bg-neon-cyan/10 border-neon-cyan/40 shadow-glow'
                      : 'bg-obsidian-700/50 border-white/5 hover:border-white/20'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`w-5 h-5 rounded-md border-2 flex items-center justify-center transition-all ${
                        item.completed
                          ? 'border-neon-cyan bg-neon-cyan'
                          : 'border-white/20 group-hover:border-white/40'
                      }`}
                    >
                      {item.completed && (
                        <svg viewBox="0 0 12 12" className="w-3 h-3 text-obsidian-900">
                          <path d="M2 6L5 9L10 3" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
                        </svg>
                      )}
                    </div>
                    <div>
                      <p className={`text-sm font-medium ${item.completed ? 'text-neon-cyan' : 'text-white'}`}>
                        {item.label}
                      </p>
                      {item.subCategory && (
                        <p className="text-[10px] text-white/30 uppercase tracking-wider mt-0.5">
                          {item.subCategory}
                        </p>
                      )}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
