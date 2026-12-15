import { FEATURE_FLAGS } from '@/lib/constants';

/**
 * Public pages that use the landing navigation and the landing grid (`mx-auto max-w-[1280px] px-4 sm:px-8 lg:px-12`):
 * the landing, the application, opening-notice and FAQ pages, and the legal pages. Navbar and LegalFooter both read it.
 */
export const LANDING_NAV_PATHS: readonly string[] = ['/', '/tr', '/apply', '/tr/apply', '/notify', '/tr/notify', '/faq', '/tr/faq', '/privacy', '/terms', '/refund-policy', '/report', '/tr/report'];

/** Closed viewer pages use the public navigation and the browser language. */
export function isClosedViewerPage(pathname: string) {
    return pathname === '/discover' && !FEATURE_FLAGS.enableStream && !FEATURE_FLAGS.enableDerivedReadModel;
}
