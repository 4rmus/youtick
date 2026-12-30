import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import PrivacyPage from '@/app/(site)/privacy/page';
import RefundPolicyPage from '@/app/(site)/refund-policy/page';
import TermsPage from '@/app/(site)/terms/page';
import sitemap from '@/app/sitemap';
import { LEGAL_DRAFT_NOTICE } from '@/components/legal/legal-facts';
import { InstantAccessConsent } from '@/components/v2/InstantAccessConsent';
import { INSTANT_ACCESS_CONSENT_TEXT, INSTANT_ACCESS_CONSENT_VERSION, INSTANT_ACCESS_CONSENT_TEXT_TR, INSTANT_ACCESS_CONSENT_VERSION_TR } from '@/components/v2/instant-access-consent';

// sitemap() reads the request host (root-host gate, L3); a non-root host gets the full list.
vi.mock('next/headers', () => ({ headers: async () => new Headers({ host: 'app.youtick.net' }) }));

/** Claim register (design language plan §4.4): wording never used, plus claim 14 (per-viewer watermark). */
const NEVER_USED = [
    /35\+\s*chains/i, /any token/i, /\blicensed\b/i, /\bFCA\b/, /\bMiCA\b/i, /invest/i, /\bvalue (?:will|may) (?:rise|grow)/i,
    /screen recording (?:is )?(?:blocked|prevented)/i, /instant card payment/i, /cheaper than/i,
    /forensic/i, /per[- ]viewer/i, /unique to (?:each|every) viewer/i,
];

function text(element: React.ReactElement): string {
    return renderToStaticMarkup(element).replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, ' ');
}

function expectNoNeverUsedClaims(value: string) {
    for (const pattern of NEVER_USED) expect(value).not.toMatch(pattern);
}

describe('terms draft', () => {
    const terms = text(React.createElement(TermsPage));

    it('is visibly marked as a draft pending counsel review', () => {
        expect(terms).toContain(LEGAL_DRAFT_NOTICE);
        expect(LEGAL_DRAFT_NOTICE).toMatch(/pending review by our legal counsel/);
    });

    it('states the licence model, the ticket right and its limits', () => {
        expect(terms).toContain('grants YOUTICK LTD a licence to make that video available');
        expect(terms).toContain('YOUTICK LTD sells access to the video in its own name');
        expect(terms).toContain('A ticket is not a tradable token. There is no market for tickets');
        expect(terms).toContain('cannot sell, resell, lend or transfer one');
        expect(terms).toContain('up to 3 devices at a time');
        expect(terms).toContain('A ticket does not expire');
    });

    it('states the takedown and card refund rules without naming the provider', () => {
        expect(terms).toContain('Tickets that were never played are refunded. Tickets that were already played are not refunded');
        expect(terms).toContain('our card payment provider processes the payment as reseller (merchant of record) and its own terms apply to the payment');
        expect(terms).toContain('Card payments follow our card payment provider\'s standard refund policy');
        expect(terms).toContain('Nothing in these terms excludes or limits your statutory rights as a consumer');
        expect(terms).not.toMatch(/cleeng|payment partner|USDC/i);
    });

    it('names the company, the governing law and the content rules', () => {
        expect(terms).toContain('YOUTICK LTD, a company registered in England and Wales under company number 17290900');
        expect(terms).toContain('These terms are governed by the law of England and Wales');
        expect(terms).toContain('content that infringes copyright');
        const html = renderToStaticMarkup(React.createElement(TermsPage));
        expect(html).toContain('href="/report"');
        expect(html).toContain('href="mailto:abuse@youtick.net"');
    });

    it('keeps the V1 pilot section out of the public build and uses no never-used claim', () => {
        const html = renderToStaticMarkup(React.createElement(TermsPage));
        expect(html).not.toContain('id="v1-pilot"');
        expect(html).not.toContain('id="test-tokens"');
        expect(terms).not.toMatch(/pilot|testnet|test tokens|non-refundable|14-day beta/i);
        expect(html).toContain('mailto:contact@youtick.net');
        expectNoNeverUsedClaims(terms);
    });
});

describe('refund policy draft', () => {
    const policy = text(React.createElement(RefundPolicyPage));

    it('is a visible draft with the same rules as the terms', () => {
        expect(policy).toContain(LEGAL_DRAFT_NOTICE);
        expect(policy).toContain('Refunds of card payments follow our card payment provider\'s standard refund policy');
        expect(policy).toContain('We pass the request to our card payment provider');
        expect(policy).toContain('you can no longer cancel because you changed your mind');
        expect(policy).toContain('Tickets that were never played are refunded. Tickets that were already played are not refunded');
        expect(policy).not.toMatch(/cleeng|payment partner|USDC/i);
        expect(policy).toContain('It does not affect your statutory rights as a consumer');
        expect(policy).toContain('this right ends once you start playback');
        expectNoNeverUsedClaims(policy);
    });

    it('is listed in the sitemap', async () => {
        expect((await sitemap()).map((entry) => entry.url)).toContain('https://youtick.net/refund-policy');
    });
});

describe('privacy notice draft', () => {
    const privacy = text(React.createElement(PrivacyPage));
    const html = renderToStaticMarkup(React.createElement(PrivacyPage));

    it('is a visible draft that names the controller and the ICO registration', () => {
        expect(privacy).toContain(LEGAL_DRAFT_NOTICE);
        expect(privacy).toContain('YOUTICK LTD operates youtick and is the data controller');
        expect(privacy).toContain('registration reference ZC276359');
    });

    it('describes direct account linking, key custody and public wallet operations for the new profile', () => {
        vi.stubEnv('NEXT_PUBLIC_V2_DIRECT_LOGIN', 'true');
        vi.stubEnv('NEXT_PUBLIC_V2_STUDIO_RECOVERY', 'true');
        vi.stubEnv('NEXT_PUBLIC_V2_CRYPTO_RAIL', 'on');
        try {
            const notice = text(React.createElement(PrivacyPage));
            expect(notice).toContain('do not match accounts by email');
            expect(notice).toContain('same wallet key');
            expect(notice).toContain('a compatible passkey can authorize a replacement browser key');
            expect(notice).not.toContain('Google Studio recovery');
            vi.stubEnv('NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY', 'true');
            const managed = text(React.createElement(PrivacyPage));
            expect(managed).toContain('Google Studio recovery');
            expect(managed).toContain('youtick can authorize a new publishing key');
            expect(managed).toContain('cannot link a first payout wallet after recovery');
            expect(managed).not.toContain('request a payout for card sales');
            vi.stubEnv('NEXT_PUBLIC_V2_CARD_PAYOUTS', 'true');
            const payouts = text(React.createElement(PrivacyPage));
            expect(payouts).toContain('This form cannot change your bank account');
            expect(payouts).not.toContain('NEAR Auth');
            expect(notice).toContain('Clearing site data can prevent access to Studio');
            expect(notice).not.toMatch(/NEAR Auth|Each upload approval records an approval token|Each sign-in is recorded/);
        } finally { vi.unstubAllEnvs(); }
    });

    it('explains private login custody and separately discloses upload approvals', () => {
        vi.stubEnv('NEXT_PUBLIC_V2_PRIVATE_LOGIN', 'true');
        try {
            const notice = text(React.createElement(PrivacyPage));
            expect(notice).toContain('Your sign-in token is not published on NEAR.');
            expect(notice).toContain('can regenerate the keys');
            expect(notice).toContain('Each upload approval records an approval token');
            expect(notice).not.toContain('Each sign-in is recorded');
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('discloses that each sign-in is recorded publicly on NEAR and cannot be deleted', () => {
        expect(privacy).toContain('Each sign-in is recorded on the NEAR blockchain.');
        expect(privacy).toContain('your Google account identifier');
        expect(privacy).toContain('cannot be changed or deleted');
        expect(privacy).toContain('The token does not contain your name or email address');
    });

    it('describes card payments without naming the provider, and keeps the country out of our records', () => {
        expect(privacy).toContain('you pay our card payment provider, which sells the ticket to you as reseller (merchant of record)');
        expect(privacy).toContain('We never see your card number');
        expect(privacy).toContain('We do not store your country');
        expect(privacy).not.toMatch(/cleeng|payment partner|USDC/i);
    });

    it('has the sections that forms and pages link to, with the stated retention', () => {
        for (const id of ['creator-applications', 'content-reports', 'opening-notices']) expect(html).toContain(`id="${id}"`);
        expect(privacy).toContain('12 months after the last message about it');
        expect(privacy).toContain('30 days after youtick opens');
        expect(privacy).toContain('The legal basis is your consent');
    });

    it('keeps the earlier pilot, testnet and invitation wording out of the public build', () => {
        expect(html).not.toContain('id="v1-pilot"');
        expect(privacy).not.toMatch(/pilot|testnet|invit|livepeer/i);
        expect(privacy).toContain('Cloudflare Stream');
    });

    it('omits the retired wallet connector', () => {
        expect(privacy).not.toMatch(/wallet|GitHub|jsDelivr/i);
    });


});

describe('instant-access consent at checkout', () => {
    it('asks for immediate supply and acknowledges the end of the cancellation right, under a version', () => {
        expect(INSTANT_ACCESS_CONSENT_TEXT).toMatch(/made available to me immediately as digital content/);
        expect(INSTANT_ACCESS_CONSENT_TEXT).toMatch(/14-day right to cancel ends once I start playback/);
        expect(INSTANT_ACCESS_CONSENT_VERSION).toMatch(/^[a-z0-9][a-z0-9.-]{0,63}$/);
    });

    it('uses a separate version for the Turkish text and keeps consent opt-in', () => {
        const html = renderToStaticMarkup(React.createElement(InstantAccessConsent, { checked: false, tr: true, onChange: () => undefined }));
        expect(html).toContain(INSTANT_ACCESS_CONSENT_TEXT_TR);
        expect(html).toContain('14 günlük cayma hakkımın');
        expect(html).not.toMatch(/checked=""/);
        expect(INSTANT_ACCESS_CONSENT_VERSION_TR).toMatch(/^instant-access-tr-/);
        expect(INSTANT_ACCESS_CONSENT_VERSION_TR).not.toBe(INSTANT_ACCESS_CONSENT_VERSION);
    });

    it('renders unticked by default', () => {
        const html = renderToStaticMarkup(React.createElement(InstantAccessConsent, { checked: false, onChange: () => undefined }));
        expect(html).toContain('type="checkbox"');
        expect(html).not.toMatch(/checked=""/);
        for (const path of ['/terms', '/refund-policy']) {
            const link = html.match(new RegExp(`<a[^>]*href="${path}"[^>]*>`))?.[0];
            expect(link).toContain('target="_blank"');
            expect(link).toContain('noopener');
        }
    });
});
