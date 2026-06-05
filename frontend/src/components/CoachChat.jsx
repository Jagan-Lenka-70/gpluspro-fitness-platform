/**
 * Dual-Tier Coaching Suite — AI coach streaming + premium human coach CTA.
 */
import { useState, useRef, useEffect } from 'react';

const AI_STARTERS = [
  'What should I eat post-workout?',
  'How do I break a strength plateau?',
  'Optimize my macro split for fat loss',
];

export default function CoachChat({ socket }) {
  const [tier, setTier] = useState('ai');
  const [messages, setMessages] = useState([
    { role: 'ai', text: 'Hey! I\'m your AI Personal Fitness Coach. Ask me anything about training, nutrition, or recovery.' },
  ]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamBuffer, setStreamBuffer] = useState('');
  const bottomRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamBuffer]);

  useEffect(() => {
    if (!socket) return;

    const onStream = ({ chunk, done, full }) => {
      if (!done) {
        setStreamBuffer((prev) => prev + chunk);
        setStreaming(true);
      } else {
        setMessages((prev) => [...prev, { role: 'ai', text: full }]);
        setStreamBuffer('');
        setStreaming(false);
      }
    };

    socket.on('ai:coach:stream', onStream);
    return () => socket.off('ai:coach:stream', onStream);
  }, [socket]);

  const sendMessage = (text) => {
    if (!text.trim() || streaming) return;
    setMessages((prev) => [...prev, { role: 'user', text: text.trim() }]);
    setInput('');
    socket?.emit('ai:coach:message', { message: text.trim() });
  };

  return (
    <div className="elevation-card flex flex-col h-[480px]">
      {/* Tier toggle */}
      <div className="flex rounded-xl bg-obsidian-700 p-1 mb-4">
        <button
          type="button"
          onClick={() => setTier('ai')}
          className={`flex-1 py-2.5 rounded-lg text-xs font-bold tracking-widest uppercase transition-all ${
            tier === 'ai' ? 'bg-neon-cyan/20 text-neon-cyan shadow-glow' : 'text-white/40'
          }`}
        >
          AI Coach
        </button>
        <button
          type="button"
          onClick={() => setTier('human')}
          className={`flex-1 py-2.5 rounded-lg text-xs font-bold tracking-widest uppercase transition-all ${
            tier === 'human' ? 'bg-neon-coral/20 text-neon-coral' : 'text-white/40'
          }`}
        >
          Human Coach
        </button>
      </div>

      {tier === 'ai' ? (
        <>
          <div className="flex-1 overflow-y-auto scrollbar-thin space-y-3 pr-1">
            {messages.map((msg, i) => (
              <div
                key={i}
                className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] px-4 py-3 rounded-2xl text-sm leading-relaxed ${
                    msg.role === 'user'
                      ? 'bg-neon-cyan/15 text-white border border-neon-cyan/20'
                      : 'bg-obsidian-700 text-white/80 border border-white/5'
                  }`}
                >
                  {msg.text}
                </div>
              </div>
            ))}
            {streaming && streamBuffer && (
              <div className="flex justify-start">
                <div className="max-w-[85%] px-4 py-3 rounded-2xl text-sm bg-obsidian-700 text-white/80 border border-neon-cyan/10">
                  {streamBuffer}
                  <span className="inline-block w-1.5 h-4 bg-neon-cyan ml-0.5 animate-pulse" />
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Quick starters */}
          <div className="flex gap-2 flex-wrap mt-3 mb-3">
            {AI_STARTERS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => sendMessage(s)}
                className="text-[10px] px-3 py-1.5 rounded-full border border-white/10 text-white/50 hover:border-neon-cyan/30 hover:text-neon-cyan transition-all"
              >
                {s}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && sendMessage(input)}
              placeholder="Ask your AI coach..."
              className="flex-1 bg-obsidian-700 border border-white/10 rounded-xl px-4 py-3 text-sm text-white placeholder-white/30 focus:outline-none focus:border-neon-cyan/40"
              disabled={streaming}
            />
            <button
              type="button"
              onClick={() => sendMessage(input)}
              disabled={streaming || !input.trim()}
              className="px-5 py-3 rounded-xl bg-neon-cyan/20 text-neon-cyan font-bold text-xs tracking-wider disabled:opacity-30 hover:bg-neon-cyan/30 transition-all"
            >
              SEND
            </button>
          </div>
        </>
      ) : (
        /* Premium human coach locked tier */
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6">
          <div className="w-20 h-20 rounded-full bg-gradient-to-br from-neon-coral/20 to-neon-yellow/20 border border-neon-coral/30 flex items-center justify-center mb-6">
            <svg viewBox="0 0 48 48" className="w-10 h-10" fill="none">
              <circle cx="24" cy="18" r="8" stroke="#ff6b6b" strokeWidth="2" />
              <path d="M8 42c0-8.837 7.163-16 16-16s16 7.163 16 16" stroke="#ff6b6b" strokeWidth="2" strokeLinecap="round" />
              <path d="M30 14l4-4M34 18h4" stroke="#ffe566" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </div>

          <h3 className="text-xl font-bold text-white mb-2">Premium Human Coach</h3>
          <p className="text-white/50 text-sm leading-relaxed mb-6 max-w-xs">
            Get 1-on-1 guidance from certified elite trainers. Personalized programming, live form checks, and weekly accountability calls.
          </p>

          <div className="glass-card border-neon-coral/20 p-5 w-full max-w-sm mb-6">
            <div className="flex justify-between items-baseline mb-3">
              <span className="text-white/50 text-xs uppercase tracking-widest">Membership</span>
              <span className="text-2xl font-bold text-white">₹2,999<span className="text-sm text-white/40">/mo</span></span>
            </div>
            <ul className="text-left text-sm text-white/60 space-y-2">
              <li className="flex items-center gap-2">
                <span className="text-neon-coral">✓</span> Dedicated coach assignment
              </li>
              <li className="flex items-center gap-2">
                <span className="text-neon-coral">✓</span> Weekly video check-ins
              </li>
              <li className="flex items-center gap-2">
                <span className="text-neon-coral">✓</span> Custom macro & training plans
              </li>
            </ul>
          </div>

          <button
            type="button"
            className="w-full max-w-sm py-4 rounded-xl font-bold text-sm tracking-widest uppercase bg-gradient-to-r from-neon-coral to-neon-yellow text-obsidian-900 hover:shadow-glow-coral transition-all"
          >
            Upgrade to Premium
          </button>
        </div>
      )}
    </div>
  );
}
