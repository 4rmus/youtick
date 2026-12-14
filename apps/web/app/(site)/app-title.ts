import { headers } from 'next/headers';
import { TURKISH_APP_TITLES } from '@/lib/v2/page-titles';

// The first language selects the UI. Payment eligibility still checks the full list in the browser.
export async function appTitle(path: keyof typeof TURKISH_APP_TITLES, english: string) {
    const preferred = (await headers()).get('accept-language') ?? '';
    return /^tr(?:-|,|;|$)/i.test(preferred) ? TURKISH_APP_TITLES[path] : english;
}
