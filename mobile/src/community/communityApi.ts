import { api } from '../api/runtime';
import type { CommentView, CommunityMe, CommunityPage, CommunityRules, PostView, ProfileView, ReactionKind, ReactionSummary, ReportItem, ReportReason, ReportTarget } from './types';

const BASE = '/v1/community';
const q = (params: Record<string, string | number | null | undefined>): string => {
  const parts = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
};
const id = encodeURIComponent;

/** Typed wrappers over the community endpoints. Every rule is enforced by the server; the app only mirrors it. */
export const community = {
  rules: () => api.request<CommunityRules>('GET', `${BASE}/rules`),
  me: () => api.request<CommunityMe>('GET', `${BASE}/me`),
  saveProfile: (displayName: string, bio: string) => api.request<ProfileView>('POST', `${BASE}/profile`, { displayName, bio }),
  profile: (profileId: string) => api.request<ProfileView>('GET', `${BASE}/profiles/${id(profileId)}`),
  posts: (o: { before?: string | null; author?: string | null; limit?: number } = {}) => api.request<CommunityPage<PostView>>('GET', `${BASE}/posts${q({ before: o.before, author: o.author, limit: o.limit ?? 20 })}`),
  post: (postId: string) => api.request<PostView>('GET', `${BASE}/posts/${id(postId)}`),
  createPost: (text: string) => api.request<PostView>('POST', `${BASE}/posts`, { text }),
  editPost: (postId: string, text: string) => api.request<PostView>('PATCH', `${BASE}/posts/${id(postId)}`, { text }),
  deletePost: (postId: string) => api.request<{ deleted: boolean }>('DELETE', `${BASE}/posts/${id(postId)}`),
  comments: (postId: string, after?: string | null) => api.request<CommunityPage<CommentView>>('GET', `${BASE}/posts/${id(postId)}/comments${q({ after, limit: 50 })}`),
  createComment: (postId: string, text: string) => api.request<CommentView>('POST', `${BASE}/posts/${id(postId)}/comments`, { text }),
  deleteComment: (commentId: string) => api.request<{ deleted: boolean }>('DELETE', `${BASE}/comments/${id(commentId)}`),
  /** Sets one reaction on or off (a state, so a repeated request is harmless). */
  reactToPost: (postId: string, kind: ReactionKind, active: boolean) => api.request<ReactionSummary>('POST', `${BASE}/posts/${id(postId)}/reactions`, { kind, active }),
  reactToComment: (commentId: string, kind: ReactionKind, active: boolean) => api.request<ReactionSummary>('POST', `${BASE}/comments/${id(commentId)}/reactions`, { kind, active }),
  report: (targetType: ReportTarget, targetId: string, reason: ReportReason, details: string) => api.request<{ id: string }>('POST', `${BASE}/reports`, { targetType, targetId, reason, ...(details.trim() === '' ? {} : { details }) }),
  // Moderation (moderator and admin; every request is checked again on the server).
  queue: (status: 'open' | 'resolved', before?: string | null) => api.request<CommunityPage<ReportItem>>('GET', `${BASE}/moderation/reports${q({ status, before, limit: 30 })}`),
  hide: (targetType: 'post' | 'comment', targetId: string, reason: string) => api.request<{ hidden: boolean }>('POST', `${BASE}/moderation/hide`, { targetType, targetId, reason }),
  restore: (targetType: 'post' | 'comment', targetId: string) => api.request<{ restored: boolean }>('POST', `${BASE}/moderation/restore`, { targetType, targetId }),
  mute: (profileId: string, hours: string, reason: string) => api.request<{ mutedUntil: number }>('POST', `${BASE}/moderation/mute`, { profileId, hours, reason }),
  unmute: (profileId: string) => api.request<{ unmuted: boolean }>('POST', `${BASE}/moderation/unmute`, { profileId }),
  removeReactions: (profileId: string, reason: string) => api.request<{ removed: number }>('POST', `${BASE}/moderation/reactions/remove`, { profileId, reason }),
  resolve: (reportId: string, resolution: 'actioned' | 'dismissed') => api.request<{ resolved: number }>('POST', `${BASE}/moderation/reports/${id(reportId)}/resolve`, { resolution }),
};
