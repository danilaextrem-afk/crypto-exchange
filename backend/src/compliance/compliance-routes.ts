/**
 * Compliance — HTTP routes. Registered by http-api.ts with `...complianceRoutes(...)`.
 *
 *  user routes   /v1/compliance/*          signed-in user, ONLY their own records (no id in the path)
 *  webhook       /v1/compliance/webhooks/kyc   no session: authenticated by the signature over the raw body
 *  staff routes  /v1/admin/compliance/*    role + `compliance` permission + two-factor sign-in (staff()),
 *                                          decisions also need the password again
 */
import type { IncomingMessage } from 'node:http';
import type { AuthContext } from '../accounts/accounts-service.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import { badRequest, BodyReader, cursorParam, intParam } from '../common/validate.ts';
import type { Permission } from '../admin/admin-service.ts';
import type { CaseKind, CaseStatus, DecisionReasonCode } from './cases.ts';
import { CASE_KINDS, CASE_STATUSES, DECISION_REASON_CODES } from './cases.ts';
import type { ComplianceBundle } from './compliance-service.ts';
import { COMPLIANCE_ACTIONS, toPublicReasons } from './gate.ts';
import type { KycLevel } from './providers.ts';
import { KYC_LEVELS } from './providers.ts';
import type { AuditFn } from './shared.ts';

interface RouteCtx {
  readonly req: IncomingMessage;
  readonly ip: string;
  readonly url: URL;
  readonly params: readonly string[];
  readonly auth: AuthContext;
  body(): Promise<BodyReader>;
}
export interface ComplianceRoute {
  readonly method: 'GET' | 'POST';
  readonly pattern: RegExp;
  readonly auth: boolean;
  readonly handler: (ctx: RouteCtx) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
}

const PASSWORD_FIELD = { min: 1, max: 128, trim: false } as const;
const ID = '([a-z]{3}_[A-Za-z0-9-]{8,64})';

function idOf(params: readonly string[], prefix: string): string {
  const id = params[0] ?? '';
  if (!id.startsWith(`${prefix}_`)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
  return id;
}

async function readRaw(req: IncomingMessage, limit: number): Promise<string> {
  if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new AppError(ErrorCodes.UNSUPPORTED_MEDIA_TYPE, 'Content-Type must be application/json', 415);
  const declared = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(declared) && declared > limit) throw new AppError(ErrorCodes.PAYLOAD_TOO_LARGE, `Body exceeds ${limit} bytes`, 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new AppError(ErrorCodes.PAYLOAD_TOO_LARGE, `Body exceeds ${limit} bytes`, 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function headersOf(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) out[key.toLowerCase()] = Array.isArray(value) ? value.join(',') : value;
  return out;
}

export interface ComplianceRouteDeps {
  readonly compliance: ComplianceBundle;
  readonly bodyLimitBytes: number;
  readonly audit: AuditFn;
  readonly staff: (auth: AuthContext, permission: Permission, ip: string | null) => unknown;
  readonly confirmPassword: (userId: string, password: string, ip: string | null) => Promise<unknown>;
}

export function complianceRoutes(deps: ComplianceRouteDeps): ComplianceRoute[] {
  const { compliance: c } = deps;
  const ok = (data: unknown, status = 200) => ({ status, body: { ok: true, data } });
  const user = (method: ComplianceRoute['method'], path: string, handler: ComplianceRoute['handler']): ComplianceRoute => ({ method, pattern: new RegExp(`^/v1/compliance${path}$`), auth: true, handler });
  const admin = (method: ComplianceRoute['method'], path: string, handler: ComplianceRoute['handler']): ComplianceRoute => ({
    method,
    pattern: new RegExp(`^/v1/admin/compliance${path}$`),
    auth: true,
    handler: (ctx) => {
      deps.staff(ctx.auth, 'compliance', ctx.ip);
      return handler(ctx);
    },
  });

  return [
    user('GET', '/status', ({ auth, ip }) => {
      const kyc = c.kyc.get(auth.userId);
      const actions: Record<string, unknown> = {};
      for (const action of COMPLIANCE_ACTIONS) {
        const decision = c.gate.evaluate(auth.userId, action, { ip });
        actions[action] = decision.allowed ? { allowed: true } : { allowed: false, reasons: toPublicReasons(decision.reasons) };
      }
      return ok({
        liveEnabled: c.config.liveEnabled,
        kyc: { status: kyc?.status ?? 'NOT_STARTED', level: kyc?.level ?? null, expiresAt: kyc?.expiresAt ?? null, providerAvailable: c.kyc.providerKind !== 'none' },
        consents: c.consents.list(auth.userId),
        actions,
      });
    }),
    user('POST', '/kyc/start', async ({ auth, ip, body }) => {
      const reader = await body();
      const level = reader.string('level', { max: 2, pattern: /^L[12]$/, hint: `level: ${KYC_LEVELS.join(', ')}` }) as KycLevel;
      reader.finish();
      return ok(await c.kyc.start(auth.userId, level, ip), 201);
    }),
    user('GET', '/documents', ({ auth }) => ok({ items: c.consents.list(auth.userId) })),
    user('POST', '/consents', async ({ auth, ip, body }) => {
      const reader = await body();
      const items = reader.optionalArray('documents', 10);
      reader.finish();
      if (items === undefined || items.length === 0) throw badRequest('documents is required');
      const parsed = items.map((item, index) => {
        try {
          const r = BodyReader.from(item);
          const key = r.string('key', { max: 30, pattern: /^[a-z_]+$/, hint: 'key: a document key' });
          const version = r.string('version', { max: 40, pattern: /^[A-Za-z0-9._-]+$/, hint: 'version: the version shown in the document list' });
          r.finish();
          return { key, version };
        } catch (error) {
          throw error instanceof AppError ? badRequest(`documents[${index}]: ${error.message}`) : error;
        }
      });
      return ok({ items: c.consents.accept(auth.userId, parsed, ip) });
    }),
    user('GET', '/me/export', ({ auth, ip }) => {
      const data = c.privacy.exportData(auth.userId);
      deps.audit('compliance.export', { userId: auth.userId, ip });
      return ok(data);
    }),
    user('POST', '/me/erasure-request', async ({ auth, ip, body }) => {
      const reader = await body();
      const password = reader.string('password', PASSWORD_FIELD);
      reader.finish();
      await deps.confirmPassword(auth.userId, password, ip);
      return ok(c.privacy.requestErasure(auth.userId));
    }),
    {
      method: 'POST',
      pattern: /^\/v1\/compliance\/webhooks\/kyc$/,
      auth: false,
      handler: async ({ req, ip }) => {
        const raw = await readRaw(req, deps.bodyLimitBytes);
        const outcome = await c.kyc.handleWebhook(raw, headersOf(req), ip);
        return ok(outcome.kind === 'duplicate' ? { received: true, duplicate: true } : outcome.kind === 'ignored' ? { received: true, ignored: true } : { received: true });
      },
    },
    // ---------------------------------------------------------------- staff
    admin('GET', '/cases', ({ url }) => {
      const status = url.searchParams.get('status');
      const kind = url.searchParams.get('kind');
      if (status !== null && !(CASE_STATUSES as readonly string[]).includes(status)) throw badRequest(`status: ${CASE_STATUSES.join(', ')}`);
      if (kind !== null && !(CASE_KINDS as readonly string[]).includes(kind)) throw badRequest(`kind: ${CASE_KINDS.join(', ')}`);
      const page = c.cases.queue({ status: status as CaseStatus | null, kind: kind as CaseKind | null, limit: intParam(url, 'limit', 50, 1, 200), before: cursorParam(url) });
      return ok({ items: page.items, nextCursor: page.nextCursor });
    }),
    admin('GET', `/cases/${ID}`, ({ params }) => {
      const view = c.caseView(idOf(params, 'cas'));
      if (view === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
      return ok(view);
    }),
    admin('POST', `/cases/${ID}/decision`, async ({ auth, ip, params, body }) => {
      const id = idOf(params, 'cas');
      const reader = await body();
      const decision = reader.string('decision', { max: 10, pattern: /^(approve|reject)$/, hint: 'decision: approve or reject' }) as 'approve' | 'reject';
      const reasonCode = reader.string('reasonCode', { max: 40, pattern: new RegExp(`^(${DECISION_REASON_CODES.join('|')})$`), hint: `reasonCode: ${DECISION_REASON_CODES.join(', ')}` }) as DecisionReasonCode;
      const password = reader.string('password', PASSWORD_FIELD);
      reader.finish();
      if (c.cases.get(id) === null) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
      await deps.confirmPassword(auth.userId, password, ip);
      return ok(c.cases.decide(auth.userId, id, decision, reasonCode, ip));
    }),
    admin('POST', `/users/${ID}/cases`, async ({ auth, ip, params, body }) => {
      const userId = idOf(params, 'usr');
      const reader = await body();
      const reasonCode = reader.string('reasonCode', { max: 40, pattern: new RegExp(`^(${DECISION_REASON_CODES.join('|')})$`), hint: `reasonCode: ${DECISION_REASON_CODES.join(', ')}` });
      reader.finish();
      if (!c.userExists(userId)) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
      const opened = c.cases.open(userId, 'MANUAL_REVIEW', [reasonCode], auth.userId, ip);
      return ok({ id: opened.id, created: opened.created }, opened.created ? 201 : 200);
    }),
  ];
}
