/**
 * Cult Energy & Macro Donut Tracker — inline SVG multi-layer ring chart.
 * Protein: Electric Blue | Carbs: Neon Yellow | Fats: Hot Coral
 */
export default function MacroDonutChart({ targets, consumed }) {
  const size = 220;
  const center = size / 2;
  const strokeWidth = 14;
  const radius = center - strokeWidth - 4;

  const remaining = {
    calories: Math.max(0, targets.calories - consumed.calories),
    protein: Math.max(0, targets.protein - consumed.protein),
    carbs: Math.max(0, targets.carbs - consumed.carbs),
    fats: Math.max(0, targets.fats - consumed.fats),
  };

  const rings = [
    { key: 'protein', target: targets.protein, consumed: consumed.protein, color: '#3d8bff', label: 'Protein', offset: 0 },
    { key: 'carbs', target: targets.carbs, consumed: consumed.carbs, color: '#ffe566', label: 'Carbs', offset: strokeWidth + 6 },
    { key: 'fats', target: targets.fats, consumed: consumed.fats, color: '#ff6b6b', label: 'Fats', offset: (strokeWidth + 6) * 2 },
  ];

  function arcPath(r, percent) {
    const circ = 2 * Math.PI * r;
    const offset = circ * (1 - Math.min(percent, 1));
    return { circ, offset };
  }

  const calPercent = targets.calories > 0 ? consumed.calories / targets.calories : 0;

  return (
    <div className="elevation-card flex flex-col items-center">
      <h3 className="text-sm font-semibold tracking-widest text-white/50 uppercase mb-4 self-start">
        Cult Energy & Macros
      </h3>

      <div className="relative" style={{ width: size, height: size }}>
        <svg viewBox={`0 0 ${size} ${size}`} className="w-full h-full -rotate-90">
          {/* Background rings */}
          {rings.map((ring) => {
            const r = radius - ring.offset;
            const { circ } = arcPath(r, 1);
            return (
              <circle
                key={`bg-${ring.key}`}
                cx={center}
                cy={center}
                r={r}
                fill="none"
                stroke="rgba(255,255,255,0.06)"
                strokeWidth={strokeWidth - 4}
              />
            );
          })}

          {/* Progress rings */}
          {rings.map((ring) => {
            const r = radius - ring.offset;
            const percent = ring.target > 0 ? ring.consumed / ring.target : 0;
            const { circ, offset } = arcPath(r, percent);
            return (
              <circle
                key={ring.key}
                cx={center}
                cy={center}
                r={r}
                fill="none"
                stroke={ring.color}
                strokeWidth={strokeWidth - 4}
                strokeDasharray={circ}
                strokeDashoffset={offset}
                strokeLinecap="round"
                style={{
                  filter: `drop-shadow(0 0 6px ${ring.color}80)`,
                  transition: 'stroke-dashoffset 0.6s ease',
                }}
              />
            );
          })}
        </svg>

        {/* Center calorie display */}
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-3xl font-bold text-white text-glow-cyan">
            {remaining.calories}
          </span>
          <span className="text-xs text-white/40 uppercase tracking-widest mt-1">kcal left</span>
          <span className="text-[10px] text-white/25 mt-1">
            {Math.round(calPercent * 100)}% consumed
          </span>
        </div>
      </div>

      {/* Legend */}
      <div className="flex gap-5 mt-5 w-full justify-center">
        {rings.map((ring) => (
          <div key={ring.key} className="flex items-center gap-2">
            <span
              className="w-2.5 h-2.5 rounded-full"
              style={{ backgroundColor: ring.color, boxShadow: `0 0 8px ${ring.color}` }}
            />
            <div className="text-xs">
              <span className="text-white/50">{ring.label}</span>
              <span className="text-white font-medium ml-1">
                {remaining[ring.key]}g
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
