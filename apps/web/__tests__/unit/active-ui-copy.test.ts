import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const ACTIVE_UI_FILES = [
    'app/(site)/layout.tsx',
    'app/(tr)/layout.tsx',
    'app/(site)/page.tsx',
    'app/(tr)/tr/page.tsx',
    'components/RootShell.tsx',
    'lib/site-metadata.ts',
    'components/Navbar.tsx',
    'components/RuntimeClosed.tsx',
    'components/discover/DiscoverView.tsx',
    'components/landing/LandingPage.tsx',
    'components/landing/landing-copy.ts',
    'components/landing/HeroVideo.tsx',
];

describe('active UI copy', () => {
    it('does not restore retired providers, routes, or playback claims', async () => {
        const source = (await Promise.all(ACTIVE_UI_FILES.map((file) => readFile(file, 'utf8'))))
            .join('\n')
            .toLowerCase();
        const retiredTerms = [
            ['light', 'house'],
            ['k', 'ms'],
            ['i', 'pfs'],
            ['web', '4'],
            ['d', 'rm'],
            ['/tri', 'al'],
            ['gift', ' ticket'],
            ['guest', ' access'],
            ['protected', ' playback'],
            ['release', ' gates'],
            ['playback', ' entitlement'],
        ].map((parts) => parts.join(''));

        for (const term of retiredTerms) expect(source).not.toContain(term);
    });

    it('preserves the abuse route and testnet indexing policy', async () => {
        const [terms, legalFacts, layout, robots] = await Promise.all([
            readFile('app/(site)/terms/page.tsx', 'utf8'),
            readFile('components/legal/legal-facts.ts', 'utf8'),
            readFile('lib/site-metadata.ts', 'utf8'),
            readFile('app/robots.ts', 'utf8'),
        ]);
        // The terms page takes its contact addresses from the shared legal facts.
        expect(terms).toContain('COMPANY.reportsEmail');
        expect(legalFacts).toContain("reportsEmail: 'abuse@youtick.net'");
        expect(layout).toContain('index: false');
        expect(robots).toContain("disallow: '/'");
    });
});
