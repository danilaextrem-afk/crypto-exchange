/**
 * Community — HTTP routes (/v1/community/*). Registered by http-api.ts with `...communityRoutes(...)`.
 * Order of checks for every route: session (401) → the «community» flag (403 FEATURE_DISABLED, the
 * same shape as the «ai» flag) → for moderation, role + permission + two-factor → input → action.
 */
import type { AuthContext } from '../accounts/accounts-service.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest, cursorParam, intParam } from '../common/validate.ts';
import type { BodyReader } from '../common/validate.ts';
import type { FeatureFlags } from '../admin/feature-flags.ts';
import type { Permission } from '../admin/admin-service.ts';
import type { CommunityService, ReactionKind, ReportReason, TargetType } from './community-service.ts';
import { REACTION_KINDS, REPORT_REASONS, TARGET_TYPES } from './community-service.ts';
import { COMMUNITY_RULES, LIMITS, RULES_VERSION } from './text.ts';

interface RouteCtx {
  readonly ip: string;
  readonly url: URL;
  readonly params: readonly string[];
  readonly auth: AuthContext;
  body(): Promise<BodyReader>;
}
export interface CommunityRoute {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly pattern: RegExp;
  readonly auth: true;
  readonly handler: (ctx: RouteCtx) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
}

/** Mute lengths in hours, as strings (the API carries numbers as strings). */
export const MUTE_HOURS = ['1', '6', '24', '72', '168', '720'] as const;
const ID = '([a-z]{3}_[A-Za-z0-9-]{8,64})';

function idOf(params: readonly string[], prefix: string): string {
  const id = params[0] ?? '';
  if (!id.startsWith(`${prefix}_`)) throw new AppError(ErrorCodes.NOT_FOUND, 'Не найдено', 404);
  return id;
}

export function communityRoutes(deps: { community: CommunityService; flags?: FeatureFlags; staff: (auth: AuthContext, permission: Permission, ip: string | null) => unknown }): CommunityRoute[] {
  const { community, flags } = deps;
  const ok = (data: unknown, status = 200) => ({ status, body: { ok: true, data } });
  const on = (): void => {
    if (flags?.isOn('community') === false) throw new AppError(ErrorCodes.FEATURE_DISABLED, 'Сообщество временно отключено администратором', 403);
  };
  const route = (method: CommunityRoute['method'], path: string, handler: CommunityRoute['handler']): CommunityRoute => ({ method, pattern: new RegExp(`^/v1/community${path}$`), auth: true, handler: (ctx) => { on(); return handler(ctx); } });
  const moderate = (method: CommunityRoute['method'], path: string, handler: CommunityRoute['handler']): CommunityRoute =>
    route(method, `/moderation${path}`, (ctx) => {
      deps.staff(ctx.auth, 'community.moderate', ctx.ip);
      return handler(ctx);
    });
  const text = (reader: BodyReader, name = 'text'): unknown => {
    // The value goes through cleanContent (type, length, characters); here only the shape is read.
    const value = reader.optionalString(name, { min: 0, max: 20_000, trim: false });
    if (value === undefined) throw badRequest(`${name} is required`);
    return value;
  };
  const reasonText = (reader: BodyReader): string => reader.string('reason', { min: 3, max: LIMITS.reasonMax });

  return [
    route('GET', '/rules', () => ok({ version: RULES_VERSION, rules: COMMUNITY_RULES, limits: { postMax: LIMITS.postMax, commentMax: LIMITS.commentMax, bioMax: LIMITS.bioMax, nameMin: LIMITS.nameMin, nameMax: LIMITS.nameMax } })),
    route('GET', '/me', ({ auth }) => ok(community.me(auth.userId))),
    route('POST', '/profile', async ({ auth, body }) => {
      const reader = await body();
      const displayName = reader.optionalString('displayName', { min: 0, max: 200 });
      const bio = reader.optionalString('bio', { min: 0, max: 2_000 });
      reader.finish();
      return ok(community.saveProfile(auth.userId, { displayName: displayName ?? '', bio }));
    }),
    route('GET', `/profiles/${ID}`, ({ params }) => ok(community.profile(idOf(params, 'mbr')))),
    route('GET', '/posts', ({ auth, url }) => {
      const author = url.searchParams.get('author');
      if (author !== null && !/^mbr_[A-Za-z0-9-]{8,64}$/.test(author)) throw badRequest('author must be a member id');
      return ok(community.listPosts(auth.userId, { limit: intParam(url, 'limit', 20, 1, 50), before: cursorParam(url), authorProfileId: author }));
    }),
    route('POST', '/posts', async ({ auth, body }) => {
      const reader = await body();
      const t = text(reader);
      reader.finish();
      return ok(community.createPost(auth.userId, t), 201);
    }),
    route('GET', `/posts/${ID}`, ({ auth, params }) => ok(community.getPost(auth.userId, idOf(params, 'cpo')))),
    route('PATCH', `/posts/${ID}`, async ({ auth, params, body }) => {
      const reader = await body();
      const t = text(reader);
      reader.finish();
      return ok(community.editPost(auth.userId, idOf(params, 'cpo'), t));
    }),
    route('DELETE', `/posts/${ID}`, ({ auth, params }) => {
      community.deletePost(auth.userId, idOf(params, 'cpo'));
      return ok({ deleted: true });
    }),
    route('GET', `/posts/${ID}/comments`, ({ auth, params, url }) => {
      const after = url.searchParams.get('after');
      if (after !== null && after !== '' && !/^\d{1,15}$/.test(after)) throw badRequest('after must be a cursor returned by the previous page');
      return ok(community.listComments(auth.userId, idOf(params, 'cpo'), { limit: intParam(url, 'limit', 30, 1, 100), after: after === null || after === '' ? null : Number(after) }));
    }),
    route('POST', `/posts/${ID}/comments`, async ({ auth, params, body }) => {
      const reader = await body();
      const t = text(reader);
      reader.finish();
      return ok(community.createComment(auth.userId, idOf(params, 'cpo'), t), 201);
    }),
    route('POST', `/posts/${ID}/reactions`, async ({ auth, params, body }) => {
      const reader = await body();
      const kind = reader.oneOf('kind', REACTION_KINDS) as ReactionKind;
      const active = reader.optionalBoolean('active');
      reader.finish();
      return ok(community.setReaction(auth.userId, 'post', idOf(params, 'cpo'), kind, active ?? true));
    }),
    route('POST', `/comments/${ID}/reactions`, async ({ auth, params, body }) => {
      const reader = await body();
      const kind = reader.oneOf('kind', REACTION_KINDS) as ReactionKind;
      const active = reader.optionalBoolean('active');
      reader.finish();
      return ok(community.setReaction(auth.userId, 'comment', idOf(params, 'ccm'), kind, active ?? true));
    }),
    route('PATCH', `/comments/${ID}`, async ({ auth, params, body }) => {
      const reader = await body();
      const t = text(reader);
      reader.finish();
      return ok(community.editComment(auth.userId, idOf(params, 'ccm'), t));
    }),
    route('DELETE', `/comments/${ID}`, ({ auth, params }) => {
      community.deleteComment(auth.userId, idOf(params, 'ccm'));
      return ok({ deleted: true });
    }),
    route('POST', '/reports', async ({ auth, body }) => {
      const reader = await body();
      const targetType = reader.string('targetType', { max: 10, pattern: /^(post|comment|profile)$/, hint: 'targetType: post, comment or profile' }) as TargetType;
      const targetId = reader.string('targetId', { max: 80, pattern: /^[a-z]{3}_[A-Za-z0-9-]{8,64}$/, hint: 'targetId has an invalid format' });
      const reason = reader.string('reason', { max: 20, pattern: new RegExp(`^(${REPORT_REASONS.join('|')})$`), hint: `reason: ${REPORT_REASONS.join(', ')}` }) as ReportReason;
      const details = reader.optionalString('details', { min: 0, max: 5_000 });
      reader.finish();
      if (!(TARGET_TYPES as readonly string[]).includes(targetType)) throw badRequest('unknown targetType');
      return ok(community.report(auth.userId, { targetType, targetId, reason, details }), 201);
    }),

    // ------------------------------------------------------------ moderation: moderator and admin only
    moderate('GET', '/reports', ({ auth, url }) => {
      const status = url.searchParams.get('status') ?? 'open';
      if (status !== 'open' && status !== 'resolved') throw badRequest('status: open or resolved');
      void auth;
      return ok(community.queue({ status, limit: intParam(url, 'limit', 30, 1, 100), before: cursorParam(url) }));
    }),
    moderate('POST', '/hide', async ({ auth, ip, body }) => {
      const reader = await body();
      const targetType = reader.string('targetType', { max: 10, pattern: /^(post|comment)$/, hint: 'targetType: post or comment' }) as 'post' | 'comment';
      const targetId = reader.string('targetId', { max: 80, pattern: /^[a-z]{3}_[A-Za-z0-9-]{8,64}$/ });
      const reason = reasonText(reader);
      const purgeReactions = reader.optionalBoolean('purgeReactions') ?? false;
      reader.finish();
      community.hide(auth.userId, ip, { targetType, targetId, reason, purgeReactions });
      return ok({ hidden: true });
    }),
    moderate('POST', '/restore', async ({ auth, ip, body }) => {
      const reader = await body();
      const targetType = reader.string('targetType', { max: 10, pattern: /^(post|comment)$/, hint: 'targetType: post or comment' }) as 'post' | 'comment';
      const targetId = reader.string('targetId', { max: 80, pattern: /^[a-z]{3}_[A-Za-z0-9-]{8,64}$/ });
      reader.finish();
      community.restore(auth.userId, ip, { targetType, targetId });
      return ok({ restored: true });
    }),
    moderate('POST', '/mute', async ({ auth, ip, body }) => {
      const reader = await body();
      const profileId = reader.string('profileId', { max: 80, pattern: /^mbr_[A-Za-z0-9-]{8,64}$/ });
      const hoursText = reader.oneOf('hours', MUTE_HOURS);
      const reason = reasonText(reader);
      reader.finish();
      const hours = Number(hoursText);
      return ok(community.mute(auth.userId, ip, { profileId, hours, reason }));
    }),
    moderate('POST', '/reactions/remove', async ({ auth, ip, body }) => {
      const reader = await body();
      const profileId = reader.string('profileId', { max: 80, pattern: /^mbr_[A-Za-z0-9-]{8,64}$/ });
      const reason = reasonText(reader);
      reader.finish();
      return ok(community.removeUserReactions(auth.userId, ip, { profileId, reason }));
    }),
    moderate('POST', '/unmute', async ({ auth, ip, body }) => {
      const reader = await body();
      const profileId = reader.string('profileId', { max: 80, pattern: /^mbr_[A-Za-z0-9-]{8,64}$/ });
      reader.finish();
      community.unmute(auth.userId, ip, profileId);
      return ok({ unmuted: true });
    }),
    moderate('POST', `/reports/${ID}/resolve`, async ({ auth, ip, params, body }) => {
      const reader = await body();
      const resolution = reader.string('resolution', { max: 10, pattern: /^(actioned|dismissed)$/, hint: 'resolution: actioned or dismissed' }) as 'actioned' | 'dismissed';
      reader.finish();
      return ok(community.resolve(auth.userId, ip, idOf(params, 'crp'), resolution));
    }),
  ];
}
