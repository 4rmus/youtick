import type { Env } from './env';
import type { JobRecord } from './types';
import { json } from './helpers';
import { rateLimitedEnvironment } from './config';

export async function rateLimitResponse(
    request: Request,
    env: Env,
    route: string,
): Promise<Response | null> {
    if (!env.PUBLIC_BETA_RATE_LIMITER) {
        return json({ error: 'runtime_not_configured' }, 503);
    }
    const ip = request.headers.get('CF-Connecting-IP')
        || request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim()
        || 'unknown';
    try {
        if (!(await env.PUBLIC_BETA_RATE_LIMITER.limit({ key: `${route}:ip:${ip}` })).success) {
            const response = json({ error: 'rate_limited' }, 429);
            response.headers.set('Retry-After', '60');
            return response;
        }
    } catch {
        return json({ error: 'runtime_not_configured' }, 503);
    }
    return null;
}

export async function enforceAccountRateLimit(
    env: Env,
    route: string,
    account: string,
): Promise<void> {
    if (!rateLimitedEnvironment(env)) return;
    if (!env.PUBLIC_BETA_RATE_LIMITER) throw new Error('runtime_not_configured');
    let outcome: RateLimitOutcome;
    try {
        outcome = await env.PUBLIC_BETA_RATE_LIMITER.limit({ key: `${route}:account:${account}` });
    } catch {
        throw new Error('runtime_not_configured');
    }
    if (!outcome.success) throw new Error('rate_limited');
}

export function uploadDeadlineExpired(record: JobRecord): boolean {
    return record.absoluteDeadlineAtMs !== undefined && record.absoluteDeadlineAtMs <= Date.now();
}
