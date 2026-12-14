import { describe, expect, it, vi } from 'vitest';
import { parseDetails, screeningEndpoint, publishDetails } from '@/lib/v2/screening-editor';
import type { V2Config } from '@/lib/v2/config';
import { loginWithNonce } from '@/lib/near-auth/oidc';

vi.mock('@/lib/near-auth/oidc', () => ({ loginWithNonce: vi.fn() }));

const creator_id = 'b'.repeat(64);
const item = { publication_id: 'test:1', creator_id, generation: 2, availability: 'ACTIVE' };
const config = { marketContractId: 'market.testnet', relayerUrl: 'https://relay.example', auth: { provider: { issuer: 'https://issuer.test' }, clientId: 'test' } } as V2Config;
const copy = { name: 'Ada', bio: 'Director', synopsis: 'An evening.' };

describe('screening editor', () => {
    it('uses only the configured endpoint and binds the artist, work and generation', () => {
        expect(screeningEndpoint(config, item)).toBe(`https://relay.example/v1/screening?market=market.testnet&creator=${creator_id}&publication=test%3A1&generation=2`);
        expect(screeningEndpoint(config, { ...item, availability: 'TAKEDOWN' })).toBeNull();
        expect(screeningEndpoint(config, { ...item, creator_id: undefined })).toBeNull();
        expect(screeningEndpoint(config, { ...item, generation: 0 })).toBeNull();
    });
    it('accepts only validated trailer links and never takes a cover URL from a response', () => {
        const data = { ...copy, revision: 1, cover: true, trailer: null };
        expect(parseDetails(data)).toEqual(data);
        const withLink = { ...data, trailer: 'https://vimeo.com/123456' };
        expect(parseDetails(withLink)).toEqual(withLink);
        for (const invalid of [{ trailer: true }, { trailer: 'https://example.com/not-a-video' }, { name: ' ' }, { synopsis: 'a'.repeat(901) }, { bio: 4 }, { cover: 'https://untrusted.test' }, { revision: 0 }]) {
            expect(() => parseDetails({ ...data, ...invalid })).toThrow();
        }
    });
    it('does not open a publishing request if the artist cancels reauthentication', async () => {
        const send = vi.fn();
        vi.stubGlobal('fetch', send);
        vi.stubGlobal('location', { origin: 'https://app.example' });
        try {
            vi.mocked(loginWithNonce).mockRejectedValueOnce(new Error('near_auth_login_cancelled'));
            await expect(publishDetails(config, screeningEndpoint(config, item)!, { closed: false, close: vi.fn(), location: { href: '' } },
                copy, 0, 'keep', 'https://vimeo.com/123456')).rejects.toThrow('near_auth_login_cancelled');
            expect(send).not.toHaveBeenCalled();
        } finally { vi.unstubAllGlobals(); }
    });
});
