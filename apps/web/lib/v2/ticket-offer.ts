import { formatUsdc } from '../livepeer-publication';
import { cardPriceLabel, cardRailFromEnv } from './card-checkout';
import { cryptoRailEnabled } from './funding';

export const CARD_RAIL = cardRailFromEnv();

// Formatting is display-only. Card checkout verifies the original dollar label against the order.
export function displayPrice(label: string, tr: boolean): string {
    if (!tr) return label;
    const localized = label.replace('.', ',');
    return localized.startsWith('$') ? `${localized.slice(1)} USD` : localized;
}

/** Discover and checkout must agree before showing a price or asking for sign-in. */
export function ticketOffer(
    item: { price_usdc: string; availability: string } | null | undefined,
    languages: readonly string[] | null,
    paymentServiceUrl: string | null,
) {
    const cryptoRail = languages !== null && cryptoRailEnabled(languages);
    const cardPrice = CARD_RAIL && item ? cardPriceLabel(item.price_usdc) : null;
    const price = languages && paymentServiceUrl && item?.availability === 'ACTIVE'
        ? cryptoRail ? `${formatUsdc(item.price_usdc)} USDC` : cardPrice
        : null;
    return { cryptoRail, cardPrice, price };
}
