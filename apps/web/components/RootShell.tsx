import { connection } from 'next/server';
import { Navbar } from '@/components/Navbar';
import { LegalFooter } from '@/components/legal/LegalFooter';
import { QueryProvider } from '@/components/providers/QueryProvider';

/**
 * The document shell shared by the root layouts. Each root layout sets the document language
 * (`app/(site)` English, `app/(tr)` Turkish), so screen readers and CSS case mapping (i → İ) use it,
 * and passes its own font classes, so only Turkish pages preload the latin-ext subset.
 */
export async function RootShell({ lang, fontClassName, children }: {
    lang: 'en' | 'tr'; fontClassName: string; children: React.ReactNode;
}) {
    await connection();
    return (
        <html lang={lang} data-scroll-behavior="smooth">
            <body className={`${fontClassName} min-h-screen bg-background font-sans text-foreground antialiased`}>
                <QueryProvider>
                    <Navbar />
                    <main>{children}</main>
                    <LegalFooter lang={lang} />
                </QueryProvider>
            </body>
        </html>
    );
}
