/**
 * G+PRO Auth Gate Modal — Cult.fit-inspired glassmorphic obsidian overlay.
 * Two-step flow: identifier entry → OTP verification with resend countdown.
 */
import { useState, useEffect, useCallback } from 'react';
import { api } from '../lib/api.js';
import { setAuth } from '../lib/auth.js';

const RESEND_COOLDOWN = 60;

export default function LoginModal({ onAuthenticated }) {
  const [step, setStep] = useState('identifier');
  const [identifier, setIdentifier] = useState('');
  const [otp, setOtp] = useState(['', '', '', '', '', '']);
  const [sessionId, setSessionId] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [resendTimer, setResendTimer] = useState(0);

  useEffect(() => {
    if (resendTimer <= 0) return;
    const t = setTimeout(() => setResendTimer((v) => v - 1), 1000);
    return () => clearTimeout(t);
  }, [resendTimer]);

  const handleSendOTP = async (e) => {
    e?.preventDefault();
    setError('');
    if (!identifier.trim()) {
      setError('Enter your mobile number or email');
      return;
    }
    setLoading(true);
    try {
      const res = await api.sendOTP(identifier.trim());
      setSessionId(res.sessionId);
      setStep('otp');
      setResendTimer(RESEND_COOLDOWN);
      setOtp(['', '', '', '', '', '']);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (resendTimer > 0) return;
    setError('');
    setLoading(true);
    try {
      const res = await api.sendOTP(identifier.trim());
      setSessionId(res.sessionId);
      setResendTimer(RESEND_COOLDOWN);
      setOtp(['', '', '', '', '', '']);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleOtpChange = (index, value) => {
    if (!/^\d*$/.test(value)) return;
    const next = [...otp];
    next[index] = value.slice(-1);
    setOtp(next);
    setError('');

    if (value && index < 5) {
      document.getElementById(`otp-${index + 1}`)?.focus();
    }
  };

  const handleOtpKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !otp[index] && index > 0) {
      document.getElementById(`otp-${index - 1}`)?.focus();
    }
  };

  // Guest demo: local sample data only. The mock token is not a valid JWT,
  // so the API rejects it; App.jsx also blocks writes for role 'guest'.
  const handleMaybeLaterbtn = () => {
    const mockGuestToken = btoa(JSON.stringify({ 
      userId: 'guest-' + Date.now(), 
      email: 'guest@gpluspro.local', 
      role: 'guest',
      scopes: ['user:read']
    }));
    const mockUser = {
      id: 'guest-' + Date.now(),
      email: 'guest@gpluspro.local',
      role: 'guest',
      displayName: 'Guest Demo (read-only)',
      macroTargets: { protein: 150, carbs: 200, fats: 65 },
      macroConsumed: { protein: 0, carbs: 0, fats: 0 },
    };
    setAuth(mockGuestToken, mockUser);
    onAuthenticated(mockUser);
  };

  const handleVerifyOTP = useCallback(async () => {
    const code = otp.join('');
    if (code.length !== 6) {
      setError('Enter the complete 6-digit code');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await api.verifyOTP(sessionId, code, identifier.trim());
      setAuth(res.token, res.user);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
      setOtp(['', '', '', '', '', '']);
      document.getElementById('otp-0')?.focus();
    } finally {
      setLoading(false);
    }
  }, [otp, sessionId, identifier, onAuthenticated]);

  useEffect(() => {
    if (step === 'otp' && otp.every((d) => d !== '')) {
      handleVerifyOTP();
    }
  }, [otp, step, handleVerifyOTP]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Immersive dark background tray */}
      <div className="absolute inset-0 bg-obsidian-950/95 backdrop-blur-sm" />

      {/* Ambient glow accents */}
      <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-96 h-96 bg-neon-cyan/5 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute bottom-1/4 right-1/4 w-64 h-64 bg-neon-coral/5 rounded-full blur-3xl pointer-events-none" />

      {/* Glassmorphic obsidian card */}
      <div className="relative w-full max-w-md animate-slide-up">
        <div className="glass-card neon-border p-8 md:p-10">
          {/* Brand header */}
          <div className="text-center mb-10">
            <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-obsidian-700 border border-white/10 mb-5">
              <svg viewBox="0 0 40 40" className="w-8 h-8" fill="none">
                <path
                  d="M20 4L34 12V28L20 36L6 28V12L20 4Z"
                  stroke="#00e5ff"
                  strokeWidth="2"
                  fill="rgba(0,229,255,0.1)"
                />
                <path d="M20 14V26M14 20H26" stroke="#00e5ff" strokeWidth="2.5" strokeLinecap="round" />
              </svg>
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white">
              G<span className="text-neon-cyan">+</span>PRO
            </h1>
            <p className="text-white/50 text-sm mt-2 font-medium tracking-wide">
              FITNESS PLATFORM
            </p>
          </div>

          {step === 'identifier' ? (
            <form onSubmit={handleSendOTP} className="space-y-8">
              <div>
                <label className="block text-xs font-semibold tracking-widest text-white/40 uppercase mb-4">
                  Mobile Number / Email
                </label>
                <input
                  type="text"
                  className="input-line"
                  placeholder="Enter mobile or email"
                  value={identifier}
                  onChange={(e) => { setIdentifier(e.target.value); setError(''); }}
                  autoFocus
                  autoComplete="email tel"
                />
              </div>

              {error && (
                <div className="text-neon-coral text-sm text-center animate-fade-in">{error}</div>
              )}

              <button
                type="submit"
                className="btn-continue"
                disabled={loading}
              >
                {loading ? (
                  <span className="inline-flex items-center justify-center gap-2">
                    <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
                      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" className="opacity-25" />
                      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" className="opacity-75" />
                    </svg>
                    Sending...
                  </span>
                ) : 'CONTINUE'}
              </button>
            </form>
          ) : (
            <div className="space-y-8 animate-fade-in">
              <div className="text-center">
                <p className="text-white/60 text-sm">
                  Enter the 6-digit code sent to
                </p>
                <p className="text-white font-medium mt-1">{identifier}</p>
                <button
                  type="button"
                  onClick={() => { setStep('identifier'); setError(''); }}
                  className="text-neon-cyan text-xs mt-2 hover:underline"
                >
                  Change
                </button>
              </div>

              {/* OTP digit inputs */}
              <div className="flex justify-center gap-3">
                {otp.map((digit, i) => (
                  <input
                    key={i}
                    id={`otp-${i}`}
                    type="text"
                    inputMode="numeric"
                    maxLength={1}
                    value={digit}
                    onChange={(e) => handleOtpChange(i, e.target.value)}
                    onKeyDown={(e) => handleOtpKeyDown(i, e)}
                    className="w-11 h-14 text-center text-xl font-bold bg-obsidian-700 border border-white/10 rounded-xl text-white focus:outline-none focus:border-neon-cyan focus:shadow-glow transition-all"
                    autoFocus={i === 0}
                  />
                ))}
              </div>

              {error && (
                <div className="text-neon-coral text-sm text-center animate-fade-in bg-neon-coral/10 rounded-lg py-2 px-4">
                  {error}
                </div>
              )}

              <button
                type="button"
                onClick={handleVerifyOTP}
                className="btn-continue"
                disabled={loading || otp.some((d) => !d)}
              >
                {loading ? 'Verifying...' : 'VERIFY & CONTINUE'}
              </button>

              <div className="text-center">
                {resendTimer > 0 ? (
                  <p className="text-white/40 text-sm">
                    Resend code in <span className="text-neon-cyan font-mono">{resendTimer}s</span>
                  </p>
                ) : (
                  <button
                    type="button"
                    onClick={handleResend}
                    className="text-neon-cyan text-sm font-medium hover:underline"
                    disabled={loading}
                  >
                    Resend OTP
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={handleMaybeLaterbtn}
                className="w-full text-white/50 text-xs font-medium hover:text-white/70 transition-colors py-2"
              >
                View Demo (read-only)
              </button>
            </div>
          )}

          <p className="text-center text-white/25 text-xs mt-8 leading-relaxed">
            By continuing, you agree to G+PRO&apos;s Terms of Service and Privacy Policy
          </p>
        </div>
      </div>
    </div>
  );
}
