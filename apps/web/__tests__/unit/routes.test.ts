import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { describe, expect, it } from 'vitest';

async function exists(path: string): Promise<boolean> {
    try { await access(path, constants.F_OK); return true; } catch { return false; }
}

describe('Stream-only routes', () => {
    it('keeps the Turkish dark-release smoke route available', async () => {
        await expect(exists('app/(tr)/tr/page.tsx')).resolves.toBe(true);
    });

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

    it('retires wallet routes and dependencies even when old environment settings remain', async () => {
        for (const route of ['watch', 'upload', 'profile']) {
            expect(await exists(`app/(site)/${route}/page.tsx`)).toBe(false);
        }
        const { dependencies } = JSON.parse(await readFile('package.json', 'utf8'));
        expect(dependencies).not.toHaveProperty('@livepeer/react');
        expect(dependencies).not.toHaveProperty('@hot-labs/near-connect');
        const shell = await readFile('components/RootShell.tsx', 'utf8');
        expect(shell).not.toContain('WalletProvider');
    });

    it('shares one in-memory session across Discover and V2 without gating public discovery', async () => {
        const root = 'app/(site)/(viewer)';
        const shared = await readFile(root + '/layout.tsx', 'utf8');
        expect(shared).toContain('<NearAuthV2Provider>{children}</NearAuthV2Provider>');
        expect(shared).not.toContain('notFound(');
        const gated = await readFile(root + '/(v2)/layout.tsx', 'utf8');
        expect(gated).toContain('if (!v2Config()) notFound()');
        expect(gated).not.toContain('NearAuthV2Provider');
        for (const path of ['invite', 'studio', 'tickets', 'tickets/buy']) {
            expect(await exists(root + '/(v2)/' + path + '/page.tsx')).toBe(true);
        }
    });

    it('links Discover cards only to V2 screening pages', async () => {
        const card = await readFile('components/VideoCard.tsx', 'utf8');
        expect(card).toContain('/tickets/buy?publication=');
        expect(card).not.toContain('/watch?');
    });
});
