/**
 * G+PRO Fitness Platform — Mongoose Schemas
 * Compound indexes optimized for high-concurrency read/write workloads.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

/* ─── User ─────────────────────────────────────────────────────── */
const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, sparse: true, trim: true },
    role: {
      type: String,
      enum: ['user', 'coach'],
      default: 'user',
      index: true,
    },
    displayName: { type: String, default: '' },
    macroTargets: {
      calories: { type: Number, default: 2200 },
      protein: { type: Number, default: 150 },
      carbs: { type: Number, default: 250 },
      fats: { type: Number, default: 70 },
    },
    macroConsumed: {
      calories: { type: Number, default: 0 },
      protein: { type: Number, default: 0 },
      carbs: { type: Number, default: 0 },
      fats: { type: Number, default: 0 },
    },
    lastLoginAt: { type: Date },
  },
  { timestamps: true }
);

userSchema.index({ email: 1, role: 1 });
userSchema.index({ role: 1, updatedAt: -1 });

/* ─── Daily Routine / Checklist ─────────────────────────────────── */
const checklistItemSchema = new Schema(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    category: {
      type: String,
      enum: ['workout', 'supplement', 'meal'],
      required: true,
      index: true,
    },
    subCategory: { type: String },
    completed: { type: Boolean, default: false },
    completedAt: { type: Date },
  },
  { _id: false }
);

const dailyRoutineSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    date: { type: String, required: true },
    items: [checklistItemSchema],
    progressPercent: { type: Number, default: 0 },
  },
  { timestamps: true }
);

dailyRoutineSchema.index({ userId: 1, date: 1 }, { unique: true });
dailyRoutineSchema.index({ userId: 1, updatedAt: -1 });

/* ─── Coach–Client Assignment (Phase 2) ──────────────────────────
 * A coach may only see/act on clients with an ACTIVE assignment.
 * Unique pair prevents duplicate invites; re-inviting after 'ended'
 * reactivates the same document instead of creating a second row. */
const coachClientSchema = new Schema(
  {
    coachId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    clientId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: {
      type: String,
      enum: ['invited', 'active', 'ended'],
      default: 'invited',
      index: true,
    },
    invitedAt: { type: Date, default: Date.now },
    respondedAt: { type: Date },
    endedAt: { type: Date },
  },
  { timestamps: true }
);

coachClientSchema.index({ coachId: 1, clientId: 1 }, { unique: true });
coachClientSchema.index({ clientId: 1, status: 1 });

/* ─── Client Metrics (coach-verified logs, Phase 2) ──────────────
 * User-submitted logs start 'pending'; coach-entered logs for an
 * assigned client start 'verified' (the coach is the verifier).
 * Charts aggregate verified logs only. Legacy rows without a status
 * are treated as verified by queries (see core-service) so existing
 * history does not vanish from charts. */
const clientMetricSchema = new Schema(
  {
    // Idempotency key from the Redis Streams event (Phase 3). Unique+sparse:
    // at-least-once redelivery upserts on eventId and cannot duplicate a log,
    // while pre-Phase-3 rows without an eventId remain valid.
    eventId: { type: String, unique: true, sparse: true },
    coachId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    clientId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    metricType: {
      type: String,
      enum: ['weight', 'body_fat', 'macro_adjustment', 'workout_log', 'note'],
      required: true,
    },
    value: { type: Schema.Types.Mixed },
    notes: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'verified', 'rejected'],
      default: 'pending',
      index: true,
    },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    verifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    verifiedAt: { type: Date },
    rejectionReason: { type: String, default: '' },
    loggedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

clientMetricSchema.index({ coachId: 1, clientId: 1, loggedAt: -1 });
clientMetricSchema.index({ clientId: 1, metricType: 1, loggedAt: -1 });
clientMetricSchema.index({ clientId: 1, status: 1, loggedAt: -1 });

/* ─── Scheduled Event Alarms ─────────────────────────────────────── */
const scheduledEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    eventType: {
      type: String,
      enum: ['gym_time', 'supplement', 'breakfast', 'lunch', 'dinner'],
      required: true,
    },
    label: { type: String, required: true },
    scheduledAt: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    lastTriggeredAt: { type: Date },
  },
  { timestamps: true }
);

scheduledEventSchema.index({ userId: 1, eventType: 1 });
scheduledEventSchema.index({ userId: 1, enabled: 1, scheduledAt: 1 });

/* ─── Write Buffer Audit (optional persistence log) ────────────── */
const writeBufferSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    collection: { type: String, required: true },
    operation: { type: String, enum: ['upsert', 'update', 'insert'], required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    flushedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

writeBufferSchema.index({ userId: 1, flushedAt: -1 });
writeBufferSchema.index({ collection: 1, flushedAt: -1 });

export const User = mongoose.model('User', userSchema);
export const CoachClient = mongoose.model('CoachClient', coachClientSchema);
export const DailyRoutine = mongoose.model('DailyRoutine', dailyRoutineSchema);
export const ClientMetric = mongoose.model('ClientMetric', clientMetricSchema);
export const ScheduledEvent = mongoose.model('ScheduledEvent', scheduledEventSchema);
export const WriteBuffer = mongoose.model('WriteBuffer', writeBufferSchema);
