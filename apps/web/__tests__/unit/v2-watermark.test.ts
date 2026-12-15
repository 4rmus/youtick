import { describe, expect, it, vi } from 'vitest';
import { playerLanguage } from '@/lib/player-copy';
import { watermarkCode, watermarkPosition, watermarkSlot, WATERMARK_MOVE_MS } from '@/lib/v2/watermark';

const TICKET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

it('uses the same preferred browser language as My tickets unless the viewer chose one', () => {
    vi.stubGlobal('navigator', { language: 'en-US', languages: ['tr-TR', 'en-US'] });
    localStorage.removeItem('youtick:player-language');
    try {
        expect(playerLanguage()).toBe('tr');
        localStorage.setItem('youtick:player-language', 'en');
        expect(playerLanguage()).toBe('en');
    } finally {
        localStorage.removeItem('youtick:player-language');
        vi.unstubAllGlobals();
    }
});

describe('V2 ticket watermark', () => {
    it('shows a short code from the public ticket id and refuses anything else', () => {
        expect(watermarkCode(TICKET)).toBe('A1B2-C3D4');
        expect(() => watermarkCode('alice.near')).toThrow('invalid_ticket_id');
        expect(() => watermarkCode(TICKET.toUpperCase())).toThrow('invalid_ticket_id');
    });

    it('moves to a new place every slot and visits every position', () => {
        const seen = new Set<string>();
        let previous = '';
        for (let slot = 0; slot < 8; slot += 1) {
            const place = JSON.stringify(watermarkPosition(TICKET, slot));
            expect(place).not.toBe(previous);
            previous = place;
            seen.add(place);
        }
        expect(seen.size).toBe(8);
        for (const place of seen) {
            const { top, left } = JSON.parse(place) as { top: number; left: number };
            // Clear of the bottom control bar and inside the frame.
            expect(top).toBeLessThanOrEqual(62);
            expect(left).toBeLessThanOrEqual(62);
        }
    });

    it('changes slot every 30 seconds', () => {
        expect(WATERMARK_MOVE_MS).toBe(30_000);
        expect(watermarkSlot(29_999)).toBe(0);
        expect(watermarkSlot(30_000)).toBe(1);
    });
});

describe('V2 ticket player overlay copy', () => {
    it('names the ticket code without claiming a per-viewer or forensic mark, and starts nothing before play', async () => {
        const { renderToStaticMarkup } = await import('react-dom/server');
        const React = await import('react');
        const { TicketPlayer } = await import('@/components/v2/TicketPlayer');
        const html = renderToStaticMarkup(React.createElement(TicketPlayer, {
            bridgeUrl: 'https://bridge.example', network: 'testnet', contractId: 'market.testnet', ticketId: TICKET,
            device: {} as never, firstPlay: true,
        }));
        expect(html).toContain('Your ticket code A1B2-C3D4 is shown over the video while it plays.');
        expect(html).toContain('Starting playback uses your ticket.');
        expect(html).toContain('watch again while the title is on youtick');
        expect(html).toMatch(/<button[^>]*aria-describedby=/);
        expect(html).not.toMatch(/<video[^>]* (?:src|autoPlay)=/i);
        const repeat = renderToStaticMarkup(React.createElement(TicketPlayer, {
            bridgeUrl: 'https://bridge.example', network: 'testnet', contractId: 'market.testnet', ticketId: TICKET,
            device: {} as never, firstPlay: false,
        }));
        expect(repeat).not.toContain('Starting playback uses your ticket.');
        // The overlay itself appears only once playback has started.
        expect(html).not.toContain('youtick · ');
        for (const claim of [/forensic/i, /per[- ]viewer/i, /traced/i, /unique to (?:each|every) viewer/i, /recording (?:is )?(?:blocked|prevented)/i]) {
            expect(html).not.toMatch(claim);
        }
    });
});
