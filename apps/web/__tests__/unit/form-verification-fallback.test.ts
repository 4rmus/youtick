import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { CreatorApplicationForm } from '@/components/apply/CreatorApplicationForm';
import { OpeningNoticeForm } from '@/components/notify/OpeningNoticeForm';

vi.mock('@/hooks/useFormVerification', () => ({
    useFormVerification: () => ({ failed: true, token: null }),
}));

it.each(['tr', 'en'] as const)('offers email before the unavailable form fields in %s', locale => {
    for (const Form of [CreatorApplicationForm, OpeningNoticeForm]) {
        const html = renderToStaticMarkup(React.createElement(Form, { locale, siteKey: 'test' }));
        expect(html).toContain(locale === 'tr' ? 'Doğrulama tamamlanamadı' : 'Verification failed');
        expect(html).toContain('mailto:contact@youtick.net');
        expect(html).toMatch(/role="alert"[\s\S]*<(div|fieldset) hidden=""[\s\S]*<input/);
        expect(html).toMatch(/<(input|fieldset) [^>]*disabled/);
        expect(html).not.toContain('type="submit"');
    }
});
