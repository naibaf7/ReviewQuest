/**
 * Scoring. The one rule: reward care, never speed or a particular verdict. Approving and flagging pay the
 * same, racing through pays a quarter, and nothing can be earned twice.
 */
export interface Profile {
  version: 1;
  points: number;
  streak: number;
  bestStreak: number;
  lastDay?: string;
  counts: Record<Counter, number>;
  achievements: Record<string, string>;
}
export type Counter = 'chunks' | 'spots' | 'questions' | 'quizzes' | 'comments' | 'quests' | 'reviews' | 'large' | 'followUps';

export const newProfile = (): Profile => ({
  version: 1,
  points: 0,
  streak: 0,
  bestStreak: 0,
  counts: { chunks: 0, spots: 0, questions: 0, quizzes: 0, comments: 0, quests: 0, reviews: 0, large: 0, followUps: 0 },
  achievements: {},
});

export interface Achievement {
  id: string;
  name: string;
  how: string;
  test: (p: Profile) => boolean;
}
export const ACHIEVEMENTS: Achievement[] = [
  { id: 'first-review', name: 'First review', how: 'Finish a review', test: (p) => p.counts.reviews >= 1 },
  { id: 'spots', name: 'Close reader', how: 'Inspect 25 marked spots', test: (p) => p.counts.spots >= 25 },
  { id: 'questions', name: 'Curious', how: 'Ask 25 questions', test: (p) => p.counts.questions >= 25 },
  { id: 'comments', name: 'Constructive', how: 'Comment on 25 chunks', test: (p) => p.counts.comments >= 25 },
  { id: 'large', name: 'Long haul', how: 'Finish a review of 1,000+ changed lines', test: (p) => p.counts.large >= 1 },
  { id: 'follow-up', name: 'Follow-through', how: 'Finish a second-round review', test: (p) => p.counts.followUps >= 1 },
  { id: 'streak', name: 'Regular', how: 'Review 5 workdays in a row', test: (p) => p.bestStreak >= 5 },
  { id: 'veteran', name: 'Veteran', how: 'Finish 25 reviews', test: (p) => p.counts.reviews >= 25 },
];

export const pointsForLevel = (level: number) => Math.round(100 * Math.pow(level - 1, 1.6));
export function levelOf(points: number) {
  let level = 1;
  while (pointsForLevel(level + 1) <= points) level++;
  const floor = pointsForLevel(level);
  return { level, into: points - floor, span: pointsForLevel(level + 1) - floor };
}

export type GameEvent =
  | { type: 'chunk'; changed: number; risk: number; critical: boolean; seenMs: number; spots: number; inspected: number }
  | { type: 'bulk'; chunks: number }
  | { type: 'spot' }
  | { type: 'question' }
  | { type: 'comment'; reply?: boolean }
  | { type: 'quiz'; correct: boolean }
  | { type: 'quest'; critical: boolean }
  | { type: 'review'; changed: number; round: number };

export interface Reward {
  points: number;
  reason: string;
  rushed?: boolean;
  levelUp?: number;
  achievements: string[];
}

/** Minimum plausible time to actually read a chunk. Deliberately lenient. */
export const readingTime = (changed: number) => 1500 + Math.min(changed * 250, 15_000);

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The previous day that counts for a streak. Weekends never break one. */
function previousWorkday(d: Date): string {
  const p = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12);
  while (p.getDay() === 0 || p.getDay() === 6) p.setDate(p.getDate() - 1);
  return dayKey(p);
}

export function award(p: Profile, e: GameEvent, now = new Date()): Reward {
  const before = levelOf(p.points).level;
  let points = 0;
  let reason = '';
  let rushed = false;
  switch (e.type) {
    case 'chunk': {
      p.counts.chunks++;
      points = 5 + Math.min(e.changed, 60) / 4;
      points *= 1 + Math.max(0, e.risk - 1) * 0.15;
      if (e.critical) points *= 1.5;
      rushed = e.seenMs < readingTime(e.changed);
      if (rushed) points *= 0.25;
      else if (e.spots && e.inspected >= e.spots) points *= 1.2;
      reason = rushed ? 'Skimmed' : 'Chunk reviewed';
      break;
    }
    case 'bulk':
      p.counts.chunks += e.chunks;
      points = 5;
      reason = 'Generated files cleared';
      break;
    case 'spot':
      p.counts.spots++;
      points = 3;
      reason = 'Spot inspected';
      break;
    case 'question':
      p.counts.questions++;
      points = 5;
      reason = 'Question asked';
      break;
    case 'comment':
      p.counts.comments++;
      points = 10;
      reason = e.reply ? 'Reply posted' : 'Comment drafted';
      break;
    case 'quiz':
      if (e.correct) p.counts.quizzes++;
      points = e.correct ? 15 : 3;
      reason = e.correct ? 'Correct' : 'Now you know';
      break;
    case 'quest':
      p.counts.quests++;
      points = e.critical ? 40 : 20;
      reason = 'Quest complete';
      break;
    case 'review':
      p.counts.reviews++;
      if (e.changed >= 1000) p.counts.large++;
      if (e.round > 1) p.counts.followUps++;
      points = 50 + (e.round > 1 ? 25 : 0);
      reason = 'Review finished';
      break;
  }
  points = Math.max(1, Math.round(points));
  p.points += points;

  const today = dayKey(now);
  if (p.lastDay !== today) {
    const weekend = now.getDay() === 0 || now.getDay() === 6;
    const previous = previousWorkday(now);
    const alive = p.lastDay !== undefined && p.lastDay >= previous;
    if (!weekend) p.streak = alive ? p.streak + 1 : 1;
    else if (!alive || p.streak === 0) p.streak = 1;
    p.bestStreak = Math.max(p.bestStreak, p.streak);
    p.lastDay = today;
  }

  const achievements = ACHIEVEMENTS.filter((a) => !p.achievements[a.id] && a.test(p));
  for (const a of achievements) p.achievements[a.id] = now.toISOString();
  const after = levelOf(p.points);
  return {
    points,
    reason,
    rushed,
    levelUp: after.level > before ? after.level : undefined,
    achievements: achievements.map((a) => a.name),
  };
}

/** A streak that has lapsed should read as zero before the next award resets it. */
export function currentStreak(p: Profile, now = new Date()): number {
  return p.lastDay && p.lastDay >= previousWorkday(now) ? p.streak : 0;
}
