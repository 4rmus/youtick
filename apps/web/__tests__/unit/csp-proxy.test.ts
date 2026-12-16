import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { contentSecurityPolicy } from '@/lib/csp';
import { middleware } from '../../middleware';

describe('request nonce CSP', () => {
    it('allows injected styles without weakening the script policy', () => {
        const response = middleware(new NextRequest('https://youtick.net/watch'));
        const csp = response.headers.get('Content-Security-Policy');

        expect(csp).toContain("script-src 'self' 'nonce-");
        expect(csp).toContain("style-src 'self' 'nonce-");
        expect(csp).toContain("style-src-elem 'self' 'unsafe-inline'");
        expect(csp).toContain("style-src-attr 'unsafe-inline'");
        expect(csp).toContain('https://static.cloudflareinsights.com');
        expect(csp).toContain("connect-src 'self' https:");
        expect(csp).not.toMatch(/(?:^|; )script-src[^;]*'unsafe-inline'/);
        expect(csp).not.toMatch(/(?:^|; )style-src [^;]*'unsafe-inline'/);
    });

    it('allows no external frames when cards, form verification and trailers are off', () => {
        const off = contentSecurityPolicy('n', null, null, false);
        expect(off).not.toContain('cleeng');
        expect(off).not.toContain('challenges.cloudflare.com');
        expect(off).not.toContain('frame-src');
    });

    it('allows Cleeng while the card rail is on', () => {
        const on = contentSecurityPolicy('n', { script: ' https://widgets.sandbox.cleeng.com', frame: 'https://*.sandbox.cleeng.com' });
        expect(on).toMatch(/(?:^|; )script-src [^;]*https:\/\/widgets\.sandbox\.cleeng\.com/);
        expect(on).toContain('frame-src https://*.sandbox.cleeng.com');
        expect(on).not.toMatch(/(?:^|; )script-src[^;]*'unsafe-inline'/);
    });

    it('allows Turnstile on its own and alongside card checkout', () => {
        const on = contentSecurityPolicy('n', null, { script: ' https://challenges.cloudflare.com', frame: 'https://challenges.cloudflare.com' });
        expect(on).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
        expect(on).toContain('frame-src https://challenges.cloudflare.com');
        const both = contentSecurityPolicy('n', { script: ' https://widgets.sandbox.cleeng.com', frame: 'https://*.sandbox.cleeng.com' }, { script: ' https://challenges.cloudflare.com', frame: 'https://challenges.cloudflare.com' });
        expect(both).toContain('frame-src https://*.sandbox.cleeng.com https://challenges.cloudflare.com');
    });

    it('permits only the two trailer frames in V2 without adding any third-party scripts', () => {
        const policy = contentSecurityPolicy('n', null, null, true);
        expect(policy).toContain('frame-src https://www.youtube-nocookie.com https://player.vimeo.com;');
        expect(policy).not.toMatch(/script-src [^;]*(youtube|vimeo)/);
    });

    it('generates a fresh nonce for each request', () => {
        const first = middleware(new NextRequest('https://youtick.net/')).headers.get('Content-Security-Policy');
        const second = middleware(new NextRequest('https://youtick.net/')).headers.get('Content-Security-Policy');

        expect(first).not.toBe(second);
    });
});
