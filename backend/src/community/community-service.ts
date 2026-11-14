/**
 * Community — member profiles, posts, comments, reports and moderation.
 * Every rule is enforced here, on the server: ownership, mute, new-account cooldown, rate limits,
 * duplicate text. Content is plain text (see text.ts). Deleting is soft: rows stay for moderators.
 */
import { randomUUID } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { RateLimiter } from '../common/rate-limiter.ts';
import { badRequest } from '../common/validate.ts';
import type { Database } from '../db/database.ts';
import type { NotificationsService } from '../notifications/notifications-service.ts';
import type { AuditEvent } from '../security/audit-log.ts';
import { cleanContent, cleanDisplayName, duplicateKey, LIMITS } from './text.ts';

export const REPORT_REASONS = ['spam', 'profit_promises', 'signals_selling', 'solicitation', 'abuse', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const TARGET_TYPES = ['post', 'comment', 'profile'] as const;
export type TargetType = (typeof TARGET_TYPES)[number];
/** A small fixed set on purpose: no hype reactions. like = «нравится», useful = «полезно», question = «вопрос». */
export const REACTION_KINDS = ['like', 'useful', 'question'] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];
export interface ReactionSummary {
  counts: Record<ReactionKind, number>;
  /** The viewer's own reactions on this target, in REACTION_KINDS order. */
  mine: ReactionKind[];
}

export interface CommunityLimits {
  readonly newAccountCooldownMs: number;
  readonly duplicateWindowMs: number;
  readonly maxPostsPerDay: number;
  readonly posts: { capacity: number; refillPerSec: number };
  readonly comments: { capacity: number; refillPerSec: number };
  readonly reports: { capacity: number; refillPerSec: number };
  readonly profile: { capacity: number; refillPerSec: number };
  readonly reactions: { capacity: number; refillPerSec: number };
}

export const DEFAULT_LIMITS: CommunityLimits = {
  newAccountCooldownMs: 10 * 60_000,
  duplicateWindowMs: 24 * 3_600_000,
  maxPostsPerDay: 30,
  posts: { capacity: 3, refillPerSec: 1 / 30 },
  comments: { capacity: 8, refillPerSec: 1 / 10 },
  reports: { capacity: 5, refillPerSec: 1 / 20 },
  profile: { capacity: 10, refillPerSec: 1 / 30 },
  reactions: { capacity: 20, refillPerSec: 1 / 2 },
};

export interface MemberView {
  id: string;
  displayName: string;
  /** Staff members are marked so that nobody has to guess who speaks for the platform. */
  staff: boolean;
}
export interface ProfileView extends MemberView {
  bio: string;
  joinedAt: number;
  postCount: number;
}
export interface PostView {
  id: string;
  author: MemberView;
  text: string;
  createdAt: number;
  editedAt: number | null;
  commentCount: number;
  mine: boolean;
  reactions: ReactionSummary;
}
export interface CommentView {
  id: string;
  postId: string;
  author: MemberView;
  text: string;
  createdAt: number;
  editedAt: number | null;
  mine: boolean;
  reactions: ReactionSummary;
}
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ReportItem {
  id: string;
  targetType: TargetType;
  targetId: string;
  reason: ReportReason;
  details: string;
  createdAt: number;
  status: 'open' | 'resolved';
  resolution: string | null;
  /** Open reports on the same target (resolving one resolves them all). */
  reportsOnTarget: number;
  target: { state: 'visible' | 'hidden' | 'deleted' | 'missing'; text: string | null; author: MemberView | null; postId: string | null; mutedUntil: number | null };
}

export interface CommunityOptions {
  readonly db: Database;
  readonly clock: Clock;
  readonly notifications: NotificationsService;
  readonly audit: (event: AuditEvent, context: { userId?: string; ip?: string | null; details?: Record<string, string | number | boolean | null> }) => void;
  readonly limits?: Partial<CommunityLimits>;
  readonly idFactory?: () => string;
}

interface PostRow {
  seq: number;
  id: string;
  author_id: string;
  body: string;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  hidden_at: number | null;
  comments: number;
  m_id: string;
  m_name: string;
  m_staff: number;
}
interface CommentRow {
  seq: number;
  id: string;
  post_id: string;
  author_id: string;
  body: string;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  hidden_at: number | null;
  m_id: string;
  m_name: string;
  m_staff: number;
}
interface ProfileRow {
  id: string;
  user_id: string;
  display_name: string;
  bio: string;
  created_at: number;
  muted_until: number | null;
  staff: number;
}

const STAFF_SQL = '(SELECT COUNT(*) FROM user_roles r WHERE r.user_id = p.user_id)';
// Fixed SQL text built from constants (never from input); all values are bound parameters.
const PROFILE_SELECT = 'SELECT p.id, p.user_id, p.display_name, p.bio, p.created_at, p.muted_until, ' + STAFF_SQL + ' AS staff FROM community_profiles p';
export const POST_FROM =
  'SELECT x.seq, x.id, x.author_id, x.body, x.created_at, x.edited_at, x.deleted_at, x.hidden_at, ' +
  '(SELECT COUNT(*) FROM community_comments c WHERE c.post_id = x.id AND c.deleted_at IS NULL AND c.hidden_at IS NULL) AS comments, ' +
  'p.id AS m_id, p.display_name AS m_name, ' + STAFF_SQL + ' AS m_staff FROM community_posts x JOIN community_profiles p ON p.user_id = x.author_id';
const COMMENT_FROM =
  'SELECT x.seq, x.id, x.post_id, x.author_id, x.body, x.created_at, x.edited_at, x.deleted_at, x.hidden_at, ' +
  'p.id AS m_id, p.display_name AS m_name, ' + STAFF_SQL + ' AS m_staff FROM community_comments x JOIN community_profiles p ON p.user_id = x.author_id';
const HIDE_SQL = { post: 'UPDATE community_posts SET hidden_at = ?, hidden_by = ?, hidden_reason = ? WHERE id = ?', comment: 'UPDATE community_comments SET hidden_at = ?, hidden_by = ?, hidden_reason = ? WHERE id = ?' } as const;
const RESTORE_SQL = { post: 'UPDATE community_posts SET hidden_at = NULL, hidden_by = NULL, hidden_reason = NULL WHERE id = ?', comment: 'UPDATE community_comments SET hidden_at = NULL, hidden_by = NULL, hidden_reason = NULL WHERE id = ?' } as const;
const emptySummary = (): ReactionSummary => ({ counts: { like: 0, useful: 0, question: 0 }, mine: [] });
const notFound = () => new AppError(ErrorCodes.NOT_FOUND, 'Не найдено', 404);
const conflict = (reason: string, message: string) => new AppError(ErrorCodes.INVALID_REQUEST, message, 409, { reason });

export class CommunityService {
  private readonly o: CommunityOptions;
  private readonly limits: CommunityLimits;
  private readonly newId: () => string;
  private readonly limiters: Record<'posts' | 'comments' | 'reports' | 'profile' | 'reactions', RateLimiter>;

  constructor(options: CommunityOptions) {
    this.o = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.newId = options.idFactory ?? (() => randomUUID());
    const now = () => options.clock.now();
    const make = (rule: { capacity: number; refillPerSec: number }) => new RateLimiter({ ...rule, maxKeys: 50_000, now });
    this.limiters = { posts: make(this.limits.posts), comments: make(this.limits.comments), reports: make(this.limits.reports), profile: make(this.limits.profile), reactions: make(this.limits.reactions) };
  }

  // ---------------------------------------------------------------- profiles

  private profileByUser(userId: string): ProfileRow | undefined {
    return this.o.db.get<ProfileRow>(PROFILE_SELECT + ' WHERE p.user_id = ?', userId);
  }
  private profileById(id: string): ProfileRow | undefined {
    return this.o.db.get<ProfileRow>(PROFILE_SELECT + ' WHERE p.id = ?', id);
  }
  private postCount(userId: string): number {
    return Number(this.o.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_posts WHERE author_id = ? AND deleted_at IS NULL AND hidden_at IS NULL', userId)?.n ?? 0);
  }
  private profileView(row: ProfileRow): ProfileView {
    return { id: row.id, displayName: row.display_name, staff: Number(row.staff) > 0, bio: row.bio, joinedAt: Number(row.created_at), postCount: this.postCount(row.user_id) };
  }

  /** The caller's own state: profile (null until chosen), mute, and when posting opens for a new account. */
  me(userId: string): { profile: ProfileView | null; mutedUntil: number | null; postingOpensAt: number | null } {
    const row = this.profileByUser(userId);
    const now = this.o.clock.now();
    const opens = this.accountCreatedAt(userId) + this.limits.newAccountCooldownMs;
    return {
      profile: row === undefined ? null : this.profileView(row),
      mutedUntil: row?.muted_until != null && Number(row.muted_until) > now ? Number(row.muted_until) : null,
      postingOpensAt: opens > now ? opens : null,
    };
  }

  saveProfile(userId: string, input: { displayName: unknown; bio: unknown }): ProfileView {
    this.take('profile', userId);
    const name = cleanDisplayName(input.displayName);
    const bio = input.bio === undefined || input.bio === '' ? '' : cleanContent(input.bio, { max: LIMITS.bioMax, field: 'bio' }).text;
    const { db, clock } = this.o;
    const now = clock.now();
    const taken = db.get<{ user_id: string }>('SELECT user_id FROM community_profiles WHERE name_key = ?', name.key);
    if (taken !== undefined && taken.user_id !== userId) throw conflict('NAME_TAKEN', 'Это имя уже занято');
    const existing = this.profileByUser(userId);
    if (existing === undefined) {
      const profileId = `mbr_${this.newId()}`;
      db.run('INSERT INTO community_profiles (id, user_id, display_name, name_key, bio, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', profileId, userId, name.displayName, name.key, bio, now, now);
    } else {
      db.run('UPDATE community_profiles SET display_name = ?, name_key = ?, bio = ?, updated_at = ? WHERE user_id = ?', name.displayName, name.key, bio, now, userId);
    }
    const saved = this.profileByUser(userId);
    if (saved === undefined) throw notFound();
    return this.profileView(saved);
  }

  profile(profileId: string): ProfileView {
    const row = this.profileById(profileId);
    if (row === undefined) throw notFound();
    return this.profileView(row);
  }

  // ---------------------------------------------------------------- guards

  private accountCreatedAt(userId: string): number {
    return Number(this.o.db.get<{ created_at: number }>('SELECT created_at FROM users WHERE id = ?', userId)?.created_at ?? 0);
  }

  private take(bucket: keyof CommunityService['limiters'], userId: string): void {
    const d = this.limiters[bucket].take(userId);
    if (!d.allowed) throw new AppError(ErrorCodes.RATE_LIMITED, 'Слишком часто. Подождите немного.', 429, { reason: 'RATE_LIMITED', retryAfterMs: d.retryAfterMs });
  }

  private assertNotMuted(profile: ProfileRow): void {
    if (profile.muted_until !== null && Number(profile.muted_until) > this.o.clock.now()) {
      throw new AppError(ErrorCodes.FORBIDDEN, 'Модератор временно ограничил вам публикации', 403, { reason: 'MUTED', mutedUntil: Number(profile.muted_until) });
    }
  }

  /** The member who may write: has a profile, is not muted, the account is old enough. */
  private writer(userId: string): ProfileRow {
    const profile = this.profileByUser(userId);
    if (profile === undefined) throw conflict('PROFILE_REQUIRED', 'Сначала выберите имя в сообществе');
    this.assertNotMuted(profile);
    const now = this.o.clock.now();
    const opens = this.accountCreatedAt(userId) + this.limits.newAccountCooldownMs;
    if (opens > now) throw new AppError(ErrorCodes.FORBIDDEN, 'Новый аккаунт: публиковать можно через несколько минут после регистрации', 403, { reason: 'NEW_ACCOUNT', retryAfterMs: opens - now, opensAt: opens });
    return profile;
  }

  private checkDuplicate(userId: string, key: string, exceptId: string | null): void {
    if (key === '') return;
    const since = this.o.clock.now() - this.limits.duplicateWindowMs;
    const dup =
      this.o.db.get<{ id: string }>('SELECT id FROM community_posts WHERE author_id = ? AND text_key = ? AND created_at > ? AND id != ? LIMIT 1', userId, key, since, exceptId ?? '') ??
      this.o.db.get<{ id: string }>('SELECT id FROM community_comments WHERE author_id = ? AND text_key = ? AND created_at > ? AND id != ? LIMIT 1', userId, key, since, exceptId ?? '');
    if (dup !== undefined) throw conflict('DUPLICATE_CONTENT', 'Такой текст вы уже публиковали. Не повторяйтесь.');
  }

  // ---------------------------------------------------------------- posts

  private presentPost(row: PostRow, viewer: string, reactions: ReactionSummary): PostView {
    return { id: row.id, author: { id: row.m_id, displayName: row.m_name, staff: Number(row.m_staff) > 0 }, text: row.body, createdAt: Number(row.created_at), editedAt: row.edited_at === null ? null : Number(row.edited_at), commentCount: Number(row.comments), mine: row.author_id === viewer, reactions };
  }

  private postRow(id: string): PostRow | undefined {
    return this.o.db.get<PostRow>(POST_FROM + ' WHERE x.id = ?', id);
  }

  createPost(userId: string, rawText: unknown): PostView {
    const profile = this.writer(userId);
    const clean = cleanContent(rawText, { max: LIMITS.postMax });
    const key = duplicateKey(clean.text);
    this.checkDuplicate(userId, key, null);
    const { db, clock } = this.o;
    const now = clock.now();
    const today = Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_posts WHERE author_id = ? AND created_at > ?', userId, now - 86_400_000)?.n ?? 0);
    if (today >= this.limits.maxPostsPerDay) throw new AppError(ErrorCodes.RATE_LIMITED, 'Дневной лимит публикаций исчерпан', 429, { reason: 'DAILY_LIMIT', retryAfterMs: 3_600_000 });
    this.take('posts', userId);
    const id = `cpo_${this.newId()}`;
    db.run('INSERT INTO community_posts (id, author_id, body, text_key, created_at) VALUES (?, ?, ?, ?, ?)', id, userId, clean.text, key, now);
    void profile;
    const row = this.postRow(id);
    if (row === undefined) throw notFound();
    return this.presentPost(row, userId, this.reactionsFor('post', [id], userId).get(id) ?? emptySummary());
  }

  listPosts(viewer: string, options: { limit: number; before: number | null; authorProfileId: string | null }): Page<PostView> {
    let authorUser: string | null = null;
    if (options.authorProfileId !== null) {
      const p = this.profileById(options.authorProfileId);
      if (p === undefined) throw notFound();
      authorUser = p.user_id;
    }
    // Two fixed statements instead of "(? IS NULL OR author_id = ?)": that form hides the author from the planner,
    // which then walks the whole table by seq (measured in docs/final/db-check-result.json); this one uses community_posts_author.
    const before = options.before ?? Number.MAX_SAFE_INTEGER;
    const rows =
      authorUser === null
        ? this.o.db.all<PostRow>(POST_FROM + ' WHERE x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? ORDER BY x.seq DESC LIMIT ?', before, options.limit + 1)
        : this.o.db.all<PostRow>(POST_FROM + ' WHERE x.author_id = ? AND x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? ORDER BY x.seq DESC LIMIT ?', authorUser, before, options.limit + 1);
    const page = rows.slice(0, options.limit);
    const last = page[page.length - 1];
    const reactions = this.reactionsFor('post', page.map((r) => r.id), viewer);
    return { items: page.map((r) => this.presentPost(r, viewer, reactions.get(r.id) ?? emptySummary())), nextCursor: rows.length > options.limit && last !== undefined ? String(last.seq) : null };
  }

  getPost(viewer: string, id: string): PostView {
    const row = this.postRow(id);
    if (row === undefined || row.deleted_at !== null || row.hidden_at !== null) throw notFound();
    return this.presentPost(row, viewer, this.reactionsFor('post', [id], viewer).get(id) ?? emptySummary());
  }

  editPost(userId: string, id: string, rawText: unknown): PostView {
    const row = this.postRow(id);
    if (row === undefined || row.deleted_at !== null || row.hidden_at !== null) throw notFound();
    if (row.author_id !== userId) throw new AppError(ErrorCodes.FORBIDDEN, 'Это чужая публикация', 403, { reason: 'NOT_OWNER' });
    this.writer(userId);
    const clean = cleanContent(rawText, { max: LIMITS.postMax });
    const key = duplicateKey(clean.text);
    this.checkDuplicate(userId, key, id);
    this.take('posts', userId);
    this.o.db.run('UPDATE community_posts SET body = ?, text_key = ?, edited_at = ? WHERE id = ? AND author_id = ?', clean.text, key, this.o.clock.now(), id, userId);
    return this.getPost(userId, id);
  }

  deletePost(userId: string, id: string): void {
    const row = this.postRow(id);
    if (row === undefined || row.deleted_at !== null) throw notFound();
    if (row.author_id !== userId) throw new AppError(ErrorCodes.FORBIDDEN, 'Это чужая публикация', 403, { reason: 'NOT_OWNER' });
    this.o.db.run('UPDATE community_posts SET deleted_at = ? WHERE id = ? AND author_id = ?', this.o.clock.now(), id, userId);
  }

  // ---------------------------------------------------------------- comments

  private presentComment(row: CommentRow, viewer: string, reactions: ReactionSummary): CommentView {
    return { id: row.id, postId: row.post_id, author: { id: row.m_id, displayName: row.m_name, staff: Number(row.m_staff) > 0 }, text: row.body, createdAt: Number(row.created_at), editedAt: row.edited_at === null ? null : Number(row.edited_at), mine: row.author_id === viewer, reactions };
  }

  private commentRow(id: string): CommentRow | undefined {
    return this.o.db.get<CommentRow>(COMMENT_FROM + ' WHERE x.id = ?', id);
  }

  createComment(userId: string, postId: string, rawText: unknown): CommentView {
    this.writer(userId);
    const post = this.postRow(postId);
    if (post === undefined || post.deleted_at !== null || post.hidden_at !== null) throw notFound();
    const clean = cleanContent(rawText, { max: LIMITS.commentMax });
    const key = duplicateKey(clean.text);
    this.checkDuplicate(userId, key, null);
    this.take('comments', userId);
    const id = `ccm_${this.newId()}`;
    const now = this.o.clock.now();
    this.o.db.transaction(() => {
      this.o.db.run('INSERT INTO community_comments (id, post_id, author_id, body, text_key, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, postId, userId, clean.text, key, now);
      // Reply to my post: through the notification center (never about my own comment; the text is not copied).
      if (post.author_id !== userId) {
        const me = this.profileByUser(userId);
        this.o.notifications.create(post.author_id, { kind: 'system', title: 'Ответ на вашу публикацию', body: `${me?.display_name ?? 'Участник'} ответил(а) на вашу публикацию в сообществе.`, data: { type: 'community_reply', postId, commentId: id } });
      }
    });
    const row = this.commentRow(id);
    if (row === undefined) throw notFound();
    return this.presentComment(row, userId, emptySummary());
  }

  listComments(viewer: string, postId: string, options: { limit: number; after: number | null }): Page<CommentView> {
    const post = this.postRow(postId);
    if (post === undefined || post.deleted_at !== null || post.hidden_at !== null) throw notFound();
    const rows = this.o.db.all<CommentRow>(COMMENT_FROM + ' WHERE x.post_id = ? AND x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq > ? ORDER BY x.seq ASC LIMIT ?', postId, options.after ?? 0, options.limit + 1);
    const page = rows.slice(0, options.limit);
    const last = page[page.length - 1];
    const reactions = this.reactionsFor('comment', page.map((r) => r.id), viewer);
    return { items: page.map((r) => this.presentComment(r, viewer, reactions.get(r.id) ?? emptySummary())), nextCursor: rows.length > options.limit && last !== undefined ? String(last.seq) : null };
  }

  editComment(userId: string, id: string, rawText: unknown): CommentView {
    const row = this.commentRow(id);
    if (row === undefined || row.deleted_at !== null || row.hidden_at !== null) throw notFound();
    if (row.author_id !== userId) throw new AppError(ErrorCodes.FORBIDDEN, 'Это чужой комментарий', 403, { reason: 'NOT_OWNER' });
    this.writer(userId);
    const clean = cleanContent(rawText, { max: LIMITS.commentMax });
    const key = duplicateKey(clean.text);
    this.checkDuplicate(userId, key, id);
    this.take('comments', userId);
    this.o.db.run('UPDATE community_comments SET body = ?, text_key = ?, edited_at = ? WHERE id = ? AND author_id = ?', clean.text, key, this.o.clock.now(), id, userId);
    const next = this.commentRow(id);
    if (next === undefined) throw notFound();
    return this.presentComment(next, userId, this.reactionsFor('comment', [id], userId).get(id) ?? emptySummary());
  }

  deleteComment(userId: string, id: string): void {
    const row = this.commentRow(id);
    if (row === undefined || row.deleted_at !== null) throw notFound();
    if (row.author_id !== userId) throw new AppError(ErrorCodes.FORBIDDEN, 'Это чужой комментарий', 403, { reason: 'NOT_OWNER' });
    this.o.db.run('UPDATE community_comments SET deleted_at = ? WHERE id = ? AND author_id = ?', this.o.clock.now(), id, userId);
  }

  // ---------------------------------------------------------------- reactions

  /** Counts and the viewer's own reactions for several targets of one type, in two indexed queries (no N+1). */
  private reactionsFor(type: 'post' | 'comment', ids: readonly string[], viewer: string): Map<string, ReactionSummary> {
    const out = new Map<string, ReactionSummary>();
    if (ids.length === 0) return out;
    // The id list is one bound JSON parameter read with json_each: no SQL text is built from input.
    const list = JSON.stringify(ids);
    for (const id of ids) out.set(id, emptySummary());
    const counts = this.o.db.all<{ target_id: string; kind: ReactionKind; n: number }>('SELECT target_id, kind, COUNT(*) AS n FROM community_reactions WHERE target_type = ? AND target_id IN (SELECT value FROM json_each(?)) GROUP BY target_id, kind', type, list);
    for (const c of counts) {
      const summary = out.get(c.target_id);
      if (summary !== undefined) summary.counts[c.kind] = Number(c.n);
    }
    const mine = this.o.db.all<{ target_id: string; kind: ReactionKind }>('SELECT target_id, kind FROM community_reactions WHERE user_id = ? AND target_type = ? AND target_id IN (SELECT value FROM json_each(?))', viewer, type, list);
    for (const m of mine) out.get(m.target_id)?.mine.push(m.kind);
    for (const summary of out.values()) summary.mine.sort((a, b) => REACTION_KINDS.indexOf(a) - REACTION_KINDS.indexOf(b));
    return out;
  }

  /** A target the public can see (not deleted, not hidden, and a comment's post too), else 404 — the same answer for missing and hidden (no IDOR probing). */
  private assertReactable(type: 'post' | 'comment', id: string): void {
    if (type === 'post') {
      const r = this.postRow(id);
      if (r === undefined || r.deleted_at !== null || r.hidden_at !== null) throw notFound();
      return;
    }
    const c = this.commentRow(id);
    if (c === undefined || c.deleted_at !== null || c.hidden_at !== null) throw notFound();
    const p = this.postRow(c.post_id);
    if (p === undefined || p.deleted_at !== null || p.hidden_at !== null) throw notFound();
  }

  /**
   * Sets one reaction on or off (a state, not a flip: repeating the same request changes nothing).
   * A reaction needs a profile and is refused while muted; taking one back is always allowed.
   * No notifications are sent for reactions (no spam, nothing to aggregate): authors see the counts.
   */
  setReaction(userId: string, type: 'post' | 'comment', targetId: string, kind: ReactionKind, active: boolean): ReactionSummary {
    this.take('reactions', userId);
    const profile = this.profileByUser(userId);
    if (profile === undefined) throw conflict('PROFILE_REQUIRED', 'Сначала выберите имя в сообществе');
    this.assertReactable(type, targetId);
    if (active) {
      this.assertNotMuted(profile);
      this.o.db.run('INSERT OR IGNORE INTO community_reactions (user_id, target_type, target_id, kind, created_at) VALUES (?, ?, ?, ?, ?)', userId, type, targetId, kind, this.o.clock.now());
    } else {
      this.o.db.run('DELETE FROM community_reactions WHERE user_id = ? AND target_type = ? AND target_id = ? AND kind = ?', userId, type, targetId, kind);
    }
    return this.reactionsFor(type, [targetId], userId).get(targetId) ?? emptySummary();
  }

  // ---------------------------------------------------------------- reports

  report(userId: string, input: { targetType: TargetType; targetId: string; reason: ReportReason; details: unknown }): { id: string } {
    const { db, clock } = this.o;
    let details = '';
    if (input.details !== undefined && input.details !== '') details = cleanContent(input.details, { max: LIMITS.reportDetailsMax, field: 'details' }).text;
    // The target must exist and be somebody else's; the answer for a missing one is the same 404.
    const ownerUser = this.targetOwner(input.targetType, input.targetId);
    if (ownerUser === null) throw notFound();
    if (ownerUser === userId) throw badRequest('Нельзя пожаловаться на свой материал');
    this.take('reports', userId);
    const id = `crp_${this.newId()}`;
    try {
      db.run('INSERT INTO community_reports (id, reporter_id, target_type, target_id, reason, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, userId, input.targetType, input.targetId, input.reason, details, clock.now());
    } catch (error) {
      if (/UNIQUE/i.test(String((error as Error).message))) throw conflict('ALREADY_REPORTED', 'Вы уже жаловались на это');
      throw error;
    }
    return { id };
  }

  /** The user id behind a reportable target that is still publicly visible, else null. */
  private targetOwner(type: TargetType, id: string): string | null {
    if (type === 'post') {
      const r = this.postRow(id);
      return r === undefined || r.deleted_at !== null || r.hidden_at !== null ? null : r.author_id;
    }
    if (type === 'comment') {
      const r = this.commentRow(id);
      return r === undefined || r.deleted_at !== null || r.hidden_at !== null ? null : r.author_id;
    }
    return this.profileById(id)?.user_id ?? null;
  }

  // ---------------------------------------------------------------- moderation (callers check the permission first)

  private actorAudit(actor: string, ip: string | null, details: Record<string, string | number | boolean | null>): void {
    this.o.audit('admin.post_moderated', { userId: actor, ip, details });
  }

  queue(options: { status: 'open' | 'resolved'; limit: number; before: number | null }): Page<ReportItem> {
    const rows = this.o.db.all<{ seq: number; id: string; target_type: TargetType; target_id: string; reason: ReportReason; details: string; created_at: number; status: 'open' | 'resolved'; resolution: string | null }>(
      'SELECT seq, id, target_type, target_id, reason, details, created_at, status, resolution FROM community_reports WHERE status = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
      options.status,
      options.before ?? Number.MAX_SAFE_INTEGER,
      options.limit + 1,
    );
    const page = rows.slice(0, options.limit);
    const last = page[page.length - 1];
    const now = this.o.clock.now();
    const items = page.map((r): ReportItem => {
      const count = Number(this.o.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM community_reports WHERE target_type = ? AND target_id = ? AND status = 'open'", r.target_type, r.target_id)?.n ?? 0);
      return { id: r.id, targetType: r.target_type, targetId: r.target_id, reason: r.reason, details: r.details, createdAt: Number(r.created_at), status: r.status, resolution: r.resolution, reportsOnTarget: count, target: this.preview(r.target_type, r.target_id, now) };
    });
    return { items, nextCursor: rows.length > options.limit && last !== undefined ? String(last.seq) : null };
  }

  private preview(type: TargetType, id: string, now: number): ReportItem['target'] {
    const member = (m: { m_id: string; m_name: string; m_staff: number }): MemberView => ({ id: m.m_id, displayName: m.m_name, staff: Number(m.m_staff) > 0 });
    if (type === 'post') {
      const r = this.postRow(id);
      if (r === undefined) return { state: 'missing', text: null, author: null, postId: null, mutedUntil: null };
      return { state: r.deleted_at !== null ? 'deleted' : r.hidden_at !== null ? 'hidden' : 'visible', text: r.body, author: member(r), postId: r.id, mutedUntil: this.mutedUntilOf(r.author_id, now) };
    }
    if (type === 'comment') {
      const r = this.commentRow(id);
      if (r === undefined) return { state: 'missing', text: null, author: null, postId: null, mutedUntil: null };
      return { state: r.deleted_at !== null ? 'deleted' : r.hidden_at !== null ? 'hidden' : 'visible', text: r.body, author: member(r), postId: r.post_id, mutedUntil: this.mutedUntilOf(r.author_id, now) };
    }
    const p = this.profileById(id);
    if (p === undefined) return { state: 'missing', text: null, author: null, postId: null, mutedUntil: null };
    return { state: 'visible', text: p.bio, author: { id: p.id, displayName: p.display_name, staff: Number(p.staff) > 0 }, postId: null, mutedUntil: this.mutedUntilOf(p.user_id, now) };
  }

  private mutedUntilOf(userId: string, now: number): number | null {
    const m = this.profileByUser(userId)?.muted_until;
    return m !== null && m !== undefined && Number(m) > now ? Number(m) : null;
  }

  private authorOf(type: 'post' | 'comment', id: string): { userId: string; hidden: boolean } {
    const r = type === 'post' ? this.postRow(id) : this.commentRow(id);
    if (r === undefined || r.deleted_at !== null) throw notFound();
    return { userId: r.author_id, hidden: r.hidden_at !== null };
  }

  hide(actor: string, ip: string | null, input: { targetType: 'post' | 'comment'; targetId: string; reason: string; purgeReactions?: boolean }): void {
    const owner = this.authorOf(input.targetType, input.targetId);
    let purged = 0;
    this.o.db.transaction(() => {
      this.o.db.run(HIDE_SQL[input.targetType], this.o.clock.now(), actor, input.reason, input.targetId);
      // Hidden content shows no counts anyway; purging also drops the reactions so a later restore starts clean.
      if (input.purgeReactions === true) purged = this.deleteTargetReactions(input.targetType, input.targetId);
      if (!owner.hidden) {
        this.o.notifications.create(owner.userId, { kind: 'system', title: 'Материал скрыт модератором', body: `Ваш${input.targetType === 'post' ? 'а публикация' : ' комментарий'} скрыт(а) за нарушение правил сообщества. Причина: ${input.reason.slice(0, 200)}`, data: { type: 'community_hidden', targetType: input.targetType, targetId: input.targetId } });
      }
    });
    this.actorAudit(actor, ip, { action: 'hide', target: input.targetType, id: input.targetId, owner: owner.userId, reactionsPurged: purged });
  }

  private deleteTargetReactions(type: 'post' | 'comment', id: string): number {
    const n = Number(this.o.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_reactions WHERE target_type = ? AND target_id = ?', type, id)?.n ?? 0);
    if (n > 0) this.o.db.run('DELETE FROM community_reactions WHERE target_type = ? AND target_id = ?', type, id);
    return n;
  }

  private deleteUserReactions(userId: string): number {
    const n = Number(this.o.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM community_reactions WHERE user_id = ?', userId)?.n ?? 0);
    if (n > 0) this.o.db.run('DELETE FROM community_reactions WHERE user_id = ?', userId);
    return n;
  }

  /** Removes every reaction a member has given (reaction abuse). Audited with the number removed. */
  removeUserReactions(actor: string, ip: string | null, input: { profileId: string; reason: string }): { removed: number } {
    const p = this.profileById(input.profileId);
    if (p === undefined) throw notFound();
    const removed = this.deleteUserReactions(p.user_id);
    this.actorAudit(actor, ip, { action: 'reactions_remove', target: 'profile', id: p.id, removed, reason: input.reason.slice(0, 200) });
    return { removed };
  }

  restore(actor: string, ip: string | null, input: { targetType: 'post' | 'comment'; targetId: string }): void {
    this.authorOf(input.targetType, input.targetId);
    this.o.db.run(RESTORE_SQL[input.targetType], input.targetId);
    this.actorAudit(actor, ip, { action: 'restore', target: input.targetType, id: input.targetId });
  }

  mute(actor: string, ip: string | null, input: { profileId: string; hours: number; reason: string }): { mutedUntil: number } {
    const p = this.profileById(input.profileId);
    if (p === undefined) throw notFound();
    if (p.user_id === actor) throw conflict('SELF', 'Нельзя ограничить себя');
    if (Number(p.staff) > 0) throw conflict('STAFF', 'Нельзя ограничить сотрудника: сначала снимите роль');
    const until = this.o.clock.now() + input.hours * 3_600_000;
    this.o.db.transaction(() => {
      this.o.db.run('UPDATE community_profiles SET muted_until = ?, muted_reason = ? WHERE id = ?', until, input.reason, p.id);
      this.o.notifications.create(p.user_id, { kind: 'system', title: 'Публикации временно ограничены', body: `Модератор ограничил публикации в сообществе на ${input.hours} ч. Причина: ${input.reason.slice(0, 200)}`, data: { type: 'community_muted' } });
    });
    this.actorAudit(actor, ip, { action: 'mute', target: 'profile', id: p.id, hours: input.hours });
    return { mutedUntil: until };
  }

  unmute(actor: string, ip: string | null, profileId: string): void {
    const p = this.profileById(profileId);
    if (p === undefined) throw notFound();
    this.o.db.run('UPDATE community_profiles SET muted_until = NULL, muted_reason = NULL WHERE id = ?', p.id);
    this.actorAudit(actor, ip, { action: 'unmute', target: 'profile', id: p.id });
  }

  /** Resolves this report and every other open report on the same target; each reporter is notified. */
  resolve(actor: string, ip: string | null, reportId: string, resolution: 'actioned' | 'dismissed'): { resolved: number } {
    const { db, clock } = this.o;
    const first = db.get<{ target_type: string; target_id: string; status: string }>('SELECT target_type, target_id, status FROM community_reports WHERE id = ?', reportId);
    if (first === undefined) throw notFound();
    if (first.status !== 'open') throw conflict('ALREADY_RESOLVED', 'Жалоба уже рассмотрена');
    const open = db.all<{ id: string; reporter_id: string }>("SELECT id, reporter_id FROM community_reports WHERE target_type = ? AND target_id = ? AND status = 'open'", first.target_type, first.target_id);
    db.transaction(() => {
      for (const r of open) {
        db.run("UPDATE community_reports SET status = 'resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?", actor, clock.now(), resolution, r.id);
        this.o.notifications.create(r.reporter_id, {
          kind: 'system',
          title: 'Ваша жалоба рассмотрена',
          body: resolution === 'actioned' ? 'Спасибо: модератор принял меры.' : 'Модератор рассмотрел жалобу и не нашёл нарушения правил.',
          data: { type: 'community_report_resolved', reportId: r.id, resolution },
        });
      }
    });
    this.actorAudit(actor, ip, { action: 'resolve', target: first.target_type, id: first.target_id, resolution, reports: open.length });
    return { resolved: open.length };
  }
}
