import { renderToReadableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import EnglishLayout from '@/app/(site)/layout';
import TurkishLayout from '@/app/(tr)/layout';

vi.mock('next/server', () => ({ connection: async () => {} }));
vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('next/font/google', () => {
    // Stand in for the font loader. Only the selected subsets affect this check.
    const font = ({ subsets }: { subsets: string[] }) => ({ variable: subsets.join(' ') });
    return { Instrument_Sans: font, Inter: font };
});

it.each([
    ['en', EnglishLayout],
    ['tr', TurkishLayout],
] as const)('sets the document language and font subsets for %s', async (lang, Layout) => {
    const stream = await renderToReadableStream(<Layout>İstanbul</Layout>);
    const html = await new Response(stream).text();
    expect(html).toMatch(new RegExp(`<html[^>]* lang="${lang}"`));
    expect(html).toContain('<main>İstanbul</main>');
    const body = html.match(/<body[^>]*>/)?.[0] ?? '';
    expect(body.match(/latin-ext/g) ?? []).toHaveLength(lang === 'tr' ? 2 : 0);
});
