/** Shapes of the community API (backend/src/community). Text fields are PLAIN TEXT: render them in <Text> only. */
export interface MemberView {
  id: string;
  displayName: string;
  staff: boolean;
}
export interface ProfileView extends MemberView {
  bio: string;
  joinedAt: number;
  postCount: number;
}
export type ReactionKind = 'like' | 'useful' | 'question';
export interface ReactionSummary {
  counts: Record<ReactionKind, number>;
  mine: ReactionKind[];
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
export interface CommunityPage<T> {
  items: T[];
  nextCursor: string | null;
}
export interface CommunityMe {
  profile: ProfileView | null;
  mutedUntil: number | null;
  postingOpensAt: number | null;
}
export interface CommunityRules {
  version: number;
  rules: string[];
  limits: { postMax: number; commentMax: number; bioMax: number; nameMin: number; nameMax: number };
}
export type ReportReason = 'spam' | 'profit_promises' | 'signals_selling' | 'solicitation' | 'abuse' | 'other';
export type ReportTarget = 'post' | 'comment' | 'profile';
export interface ReportItem {
  id: string;
  targetType: ReportTarget;
  targetId: string;
  reason: ReportReason;
  details: string;
  createdAt: number;
  status: 'open' | 'resolved';
  resolution: string | null;
  reportsOnTarget: number;
  target: { state: 'visible' | 'hidden' | 'deleted' | 'missing'; text: string | null; author: MemberView | null; postId: string | null; mutedUntil: number | null };
}
