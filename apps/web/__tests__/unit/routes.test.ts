import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ViewerLayout from '@/app/(site)/(viewer)/layout';
import V2Layout from '@/app/(site)/(viewer)/(v2)/layout';
import MissingPage from '@/app/(site)/[...missing]/page';

vi.mock('@/lib/v2/config', () => ({ v2Config: () => null }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('404'); } }));

async function exists(path: string): Promise<boolean> {
    try { await access(path, constants.F_OK); return true; } catch { return false; }
}

describe('Stream-only routes', () => {
    it('removes claim, trial and onboarding endpoints so Next returns 404', async () => {
        await expect(Promise.all([
            exists('app/claim/page.tsx'),
            exists('app/trial/page.tsx'),
            exists('app/(site)/claim/page.tsx'),
            exists('app/(site)/trial/page.tsx'),
            exists('app/api/onboarding-key/route.ts'),
            exists('app/api/trial/sponsored/route.ts'),
        ])).resolves.toEqual([false, false, false, false, false, false]);
    });

    it('keeps V1 routes retired and loads the optional direct wallet only on demand', async () => {
        for (const route of ['watch', 'upload', 'profile']) {
            expect(await exists(`app/(site)/${route}/page.tsx`)).toBe(false);
        }
        const { dependencies } = JSON.parse(await readFile('package.json', 'utf8'));
        expect(dependencies).not.toHaveProperty('@livepeer/react');
        expect(dependencies['@hot-labs/near-connect']).toMatch(/^\d+\.\d+\.\d+$/);
        const source = await readFile('lib/v2/direct-wallet.ts', 'utf8');
        expect(source).toContain("await import('@hot-labs/near-connect')");
        expect(source).toContain('autoConnect: false');
        expect(source).toContain('manifest: { wallets: []');
    });

    it('keeps public discovery open when V2 pages are unavailable', () => {
        expect(ViewerLayout({ children: 'Discover' })).toBe('Discover');
        expect(() => V2Layout({ children: 'Studio' })).toThrow('404');
        expect(MissingPage).toThrow('404');
    });

    it('ships all four ticket and creator entry points', async () => {
        for (const path of ['invite', 'studio', 'tickets', 'tickets/buy']) {
            expect(await exists('app/(site)/(viewer)/(v2)/' + path + '/page.tsx')).toBe(true);
        }
    });
});
