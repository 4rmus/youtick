import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { publicPage } from '@/components/PageShell';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

describe('shared interface styles', () => {
    it('keeps standard and compact actions touch-sized, including links styled as buttons', () => {
        expect(buttonVariants()).toContain('min-h-12');
        expect(buttonVariants({ size: 'sm' })).toContain('min-h-11');
        expect(buttonVariants({ size: 'icon' })).toContain('size-11');
        expect(publicPage.primary).toContain('bg-primary');
        expect(publicPage.primary).toContain('text-base');
        expect(publicPage.primary).not.toContain('text-sm');
        const link = renderToStaticMarkup(createElement(Button, { asChild: true }, createElement('a', { href: '/tickets' }, 'My tickets')));
        expect(link).toContain('href="/tickets"');
        expect(link).toContain('rounded-full');
        expect(link).toContain('focus-visible:outline-ring');
    });

    it('uses the same control and surface styles in public forms and app components', () => {
        const field = renderToStaticMarkup(createElement(Input, { name: 'sample' }));
        for (const style of ['rounded-xl', 'min-h-12', 'border-input', 'text-base', 'focus-visible:outline-ring']) {
            expect(publicPage.field).toContain(style);
            expect(field).toContain(style);
        }
        const card = renderToStaticMarkup(createElement(Card));
        for (const style of ['bg-card', 'border-border', 'rounded-2xl']) {
            expect(card).toContain(style);
            expect(publicPage.panel).toContain(style);
        }
    });
});
