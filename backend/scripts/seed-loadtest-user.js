/**
 * Seed a local load-test user and print a JWT for socket/k6 load tests.
 * Local Docker stack only. Usage:
 *   MONGODB_URI=mongodb://localhost:27018/gpluspro_fitness node scripts/seed-loadtest-user.js
 * Capture stdout into TOKEN env; do not paste the token into chat.
 */
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { User } from '../models.js';

const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/gpluspro_fitness';
const secret = process.env.JWT_SECRET || 'local-dev-placeholder-change-me';
// SEED_ROLE=coach mints a coach token for NOTIFY=1 notification-latency runs.
const role = process.env.SEED_ROLE === 'coach' ? 'coach' : 'user';
const email = `loadtest-${role}@gpluspro.local`;

await mongoose.connect(mongoUri);
const user = await User.findOneAndUpdate(
  { email },
  { $set: { role }, $setOnInsert: { email, displayName: 'Load Test' } },
  { upsert: true, new: true }
);
const token = jwt.sign(
  { userId: user._id, email: user.email, role: user.role, scopes: role === 'coach' ? ['coach:admin', 'user:read'] : ['user:read', 'user:write'] },
  secret,
  { expiresIn: '1d' }
);
process.stdout.write(token);
await mongoose.disconnect();
