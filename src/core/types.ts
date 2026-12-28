import type { UsageLog } from './usage';

export type Side = 'RIGHT' | 'LEFT';
export type FileStatus = 'added' | 'deleted' | 'modified' | 'renamed';

export interface DiffLine {
  kind: ' ' | '+' | '-';
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** The unit of review: a git hunk, or a slice of one when the hunk is too long to digest. */
export interface Chunk {
  id: string;
  path: string;
  oldPath?: string;
  status: FileStatus;
  hunk: number;
  part: number;
  parts: number;
  header: string;
  lines: DiffLine[];
  /** Lockfiles, generated output, snapshots... reviewed in bulk and not sent to the agent. */
  noise: boolean;
  /** Set for changes that have no text lines (binary files, pure renames, mode changes). */
  note?: string;
}

/** Which quests the agent looks into without being asked. */
export type Explain = 'always' | 'notSimple' | 'onRequest';

export interface Quest {
  id: string;
  title: string;
  goal: string;
  why: string;
  /** 1 (mechanical) to 5 (critical), or 0 when no agent has judged it. */
  risk: number;
  /** The riskiest part of the PR, worth the reviewer's best attention. */
  critical: boolean;
  noise: boolean;
  chunkIds: string[];
}

export interface Plan {
  intent: string;
  summary: string;
  watchOuts: string[];
  quests: Quest[];
  /** Set when the plan was built without the agent. */
  fallbackReason?: string;
}

export type FocusSeverity = 'look' | 'warn' | 'bug';
export interface FocusSpot {
  line: number;
  endLine: number;
  side: Side;
  severity: FocusSeverity;
  note: string;
}
export interface CodeLink {
  path: string;
  line: number;
  label: string;
}
export interface ChunkDetail {
  explanation: string;
  focus: FocusSpot[];
  links: CodeLink[];
}
export interface Quiz {
  question: string;
  options: string[];
  answer: number;
  explanation: string;
}
export interface QuestDetail {
  briefing: string;
  chunks: Record<string, ChunkDetail>;
  questions: string[];
  quiz?: Quiz;
}

export interface Draft {
  id: string;
  path: string;
  side: Side;
  line: number;
  startLine?: number;
  lineText: string;
  body: string;
  /** The line no longer exists in the diff, so the comment goes in the review body. */
  stale?: boolean;
  /** Made from one of the agent's findings. */
  finding?: boolean;
}

export interface ChatMessage {
  role: 'user' | 'agent' | 'error';
  text: string;
  chunkId?: string;
}

export interface ChunkProgress {
  status?: 'cleared' | 'flagged';
  seenMs: number;
  inspected: number[];
}

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface RepoRef {
  host: string;
  owner: string;
  name: string;
}
export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
}
export interface RemoteThread {
  id: string;
  path: string;
  line?: number;
  side: Side;
  resolved: boolean;
  outdated: boolean;
  comments: RemoteComment[];
  /** REST id of the first comment, which replies go to. */
  replyTo?: number;
  canReply?: boolean;
  canResolve?: boolean;
}
export interface RemoteComment {
  author: string;
  body: string;
  url: string;
  at?: string;
  /** For a review's summary: what the reviewer decided. */
  verdict?: string;
}

export interface RoundRecord {
  round: number;
  headSha: string;
  submittedAt: string;
  event: ReviewEvent;
  url?: string;
}

export type BackendId = 'claude' | 'codex' | 'copilot' | 'antigravity' | 'grok' | 'cursor' | 'openai';

export interface ReviewState {
  version: 1;
  key: string;
  repo?: RepoRef;
  pr?: PullRequest;
  title: string;
  mergeBase: string;
  /** What `mergeBase` is, in words. Empty when there is nothing to compare with. */
  base?: string;
  headSha: string;
  /** Branch the review was started on. Undefined for a detached checkout. */
  branch?: string;
  round: number;
  backend: BackendId;
  overviewSession?: string;
  questSessions: Record<string, string>;
  chunks: Chunk[];
  /** Chunks already cleared in an earlier round and unchanged since. */
  carried: string[];
  plan?: Plan;
  details: Record<string, QuestDetail>;
  progress: Record<string, ChunkProgress>;
  currentChunk?: string;
  drafts: Draft[];
  /** Findings already turned into drafts, so deleted ones do not come back. */
  drafted?: string[];
  /** The review summary, until it is posted. */
  body?: string;
  chats: Record<string, ChatMessage[]>;
  quizAnswers: Record<string, number>;
  threads: RemoteThread[];
  /** Comments on the PR as a whole, and review summaries. */
  conversation?: RemoteComment[];
  awarded: string[];
  pointsEarned: number;
  usage: UsageLog;
  submitted?: RoundRecord;
  history: RoundRecord[];
}
