import type { Fix } from './agents/types';
import type { Reward } from './game';
import type { SavedReview } from './store';
import type { ContextFill, ModelUsage, PlanLimit, Tokens } from './usage';
import type { BackendId, ChatMessage, Chunk, ChunkDetail, ChunkProgress, Draft, Explain, RemoteThread, ReviewEvent, Quiz, RemoteComment, RoundRecord } from './types';

export interface PlayerView {
  level: number;
  points: number;
  into: number;
  span: number;
  streak: number;
  achievements: { id: string; name: string; how: string; unlocked: boolean }[];
}
export interface QuestView {
  id: string;
  title: string;
  risk: number;
  critical: boolean;
  noise: boolean;
  total: number;
  done: number;
  lines: number;
  linesDone: number;
  flagged: number;
  files: string[];
  /** Number of its first chunk. */
  from: number;
}

export type Load = { state: 'loading'; activity?: string } | { state: 'error'; message: string; fix?: Fix } | { state: 'ready' };

export interface UsageView {
  total: Tokens;
  /** Undefined when no backend in use reports a cost. */
  costUsd?: number;
  models: (ModelUsage & { name: string })[];
  unreported: number;
  /** The conversation you would continue right now. */
  context?: ContextFill;
  limits: PlanLimit[];
}

/** Enough to recognise a chunk by. */
export interface ChunkRef {
  id: string;
  /** Place in the whole review, counted from 1 in walking order. The same everywhere it is shown. */
  number: number;
  path: string;
  lines?: [number, number];
  name?: string;
  status?: 'cleared' | 'flagged';
}

/** Stands in for a thread id where the PR's own conversation is meant. */
export const PR_ITSELF = '';

export interface ReviewView {
  /** Changes with every review and round. */
  id: string;
  screen: 'map' | 'quest' | 'finish';
  title: string;
  prNumber?: number;
  prUrl?: string;
  author?: string;
  base?: string;
  round: number;
  /** Another branch is checked out than the one under review. */
  paused?: { on: string; branch?: string; commit: string };
  /** The branch has other commits than the ones under review. */
  outdated: boolean;
  carried: number;
  progress: { done: number; total: number; minutesLeft: number };
  additions: number;
  deletions: number;
  files: number;
  intent: string;
  summary: string;
  watchOuts: string[];
  fallbackReason?: string;
  planLoad: Load;
  quests: QuestView[];
  threads: RemoteThread[];
  discussion: {
    /** Whether there is a PR to talk on. */
    available: boolean;
    conversation: RemoteComment[];
    /** Threads with a reply or change on its way, and `PR_ITSELF` for the conversation. */
    sending: string[];
    refreshing: boolean;
    error?: string;
  };
  quest?: {
    id: string;
    goal: string;
    why: string;
    briefing: string;
    questions: string[];
    /** Set while the agent has not looked into this quest and will not do so unasked. */
    waits?: 'simple' | 'onRequest';
    load: Load;
    quiz?: Omit<Quiz, 'answer' | 'explanation'> & { chosen?: number; answer?: number; explanation?: string };
    chunks: ChunkRef[];
    chat: ChatMessage[];
    chatBusy: boolean;
    chatActivity?: string;
  };
  chunk?: {
    chunk: Chunk;
    ref: ChunkRef;
    detail?: ChunkDetail;
    progress: ChunkProgress;
    drafts: Draft[];
    threads: RemoteThread[];
    drafting: boolean;
  };
  drafts: Draft[];
  finish: { canPost: boolean; ownPr: boolean; suggested: ReviewEvent; body: string; written: number; busy?: 'summary' | 'posting'; unreviewed: number; findings: number };
  usage: UsageView;
  submitted?: RoundRecord;
  pointsEarned: number;
}

export interface AppView {
  gamified: boolean;
  asDiff: boolean;
  agent: { id: BackendId; label: string; model: string; effort: string; available: boolean };
  player?: PlayerView;
  review?: ReviewView;
  busy?: string;
}

export type ToWebview =
  | { type: 'view'; view: AppView }
  | { type: 'delta'; questId: string; text: string }
  | { type: 'reward'; reward: Reward }
  | { type: 'compose'; path: string; side: 'RIGHT' | 'LEFT'; line: number; startLine?: number; chunkId: string; body?: string; /** Only moves the comment box, without taking the focus. */ quiet?: boolean }
  | { type: 'focusChat' };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'start' | 'checkout' | 'pickModel' | 'login' | 'install' | 'map' | 'finish' | 'next' | 'prev' | 'retry' | 'openPr' | 'writeSummary' | 'copyMarkdown' | 'cancelChat' | 'clearNoise' | 'showDiff' | 'newRound' | 'comeBack' | 'close' | 'conclude' | 'refreshDiscussion' | 'draftFindings' }
  | { type: 'reply'; id: string; body: string }
  | { type: 'resolve'; id: string; resolved: boolean }
  | { type: 'showThread'; id: string }
  | { type: 'showLine'; path: string; side: 'RIGHT' | 'LEFT'; line: number }
  | { type: 'openQuest'; id: string }
  | { type: 'goto'; id: string }
  | { type: 'mark'; status: 'cleared' | 'flagged' | null }
  | { type: 'inspect'; index: number }
  | { type: 'jump'; path: string; line: number }
  | { type: 'ask'; text: string }
  | { type: 'quiz'; choice: number }
  | { type: 'addDraft'; path: string; side: 'RIGHT' | 'LEFT'; line: number; startLine?: number; body: string }
  | { type: 'editDraft'; id: string; body: string }
  | { type: 'deleteDraft'; id: string }
  | { type: 'aiDraft'; hint: string }
  | { type: 'body'; text: string }
  | { type: 'submit'; event: ReviewEvent; body: string }
  | { type: 'openUrl'; url: string };

/** What the activity bar panel shows. */
export interface LauncherView {
  agent: BackendId;
  agents: { id: BackendId; label: string; found: boolean }[];
  model: string;
  models: { id: string; label: string }[];
  modelsLoad: Load;
  /** Learned from earlier runs, so unknown until this model has been used once. */
  contextWindow?: number;
  effort: string;
  efforts: { id: string; label: string }[];
  openAs: string;
  explain: Explain;
  twoColumns: boolean;
  points: boolean;
  gitMissing: boolean;
  busy: boolean;
  review?: { title: string; done: number; total: number; finished: boolean; pausedOn?: string; branch: string };
  /** Unfinished reviews other than the open one. */
  saved: (SavedReview & { root: string })[];
}
export type FromLauncher =
  | { type: 'ready' }
  | { type: 'run'; command: 'start' | 'checkout' | 'comeBack' | 'close' | 'open' | 'finish' | 'typeModel' | 'reloadModels' | 'login' | 'install' | 'installGit' | 'setup' | 'settings' | 'shortcuts' }
  | { type: 'resume'; root: string; key: string }
  | { type: 'forget'; root: string; key: string }
  | { type: 'set'; key: 'agent' | 'model' | 'effort' | 'explain' | 'openAs' | 'alwaysTwoColumns' | 'points.enabled'; value: string | boolean };
