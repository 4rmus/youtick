import { describe, expect, it } from 'vitest';
import { parseTrailer } from '../../../protocol/youtick-market-v2/trailer';

describe('public trailer links', () => {
    it('derives the privacy-enhanced YouTube player from the ID alone', () => {
        for (const url of [
            'https://youtu.be/abcdeFGH_12?si=tracking',
            'https://m.youtube.com/watch?v=abcdeFGH_12&list=other',
            'https://www.youtube.com/shorts/abcdeFGH_12',
            'https://www.youtube-nocookie.com/embed/abcdeFGH_12?autoplay=1',
        ]) {
            expect(parseTrailer(url)).toEqual({ provider: 'YouTube', url: 'https://www.youtube.com/watch?v=abcdeFGH_12',
                src: 'https://www.youtube-nocookie.com/embed/abcdeFGH_12?playsinline=1' });
        }
    });

    it('preserves the Vimeo unlisted hash but drops other player parameters', () => {
        expect(parseTrailer('https://vimeo.com/123456?share=copy')?.src).toBe('https://player.vimeo.com/video/123456?dnt=1');
        for (const url of ['https://vimeo.com/123456/abc123def4', 'https://player.vimeo.com/video/123456?h=abc123def4&dnt=0']) {
            expect(parseTrailer(url)).toEqual({ provider: 'Vimeo', url: 'https://vimeo.com/123456/abc123def4',
                src: 'https://player.vimeo.com/video/123456?h=abc123def4&dnt=1' });
        }
    });

    it('plays HTTPS MP4 files directly, retaining version queries', () => {
        const url = 'https://cdn.example.org/film/preview.MP4?v=2';
        expect(parseTrailer(url)).toEqual({ provider: 'MP4', url, src: url });
    });

    it('rejects spoofed players, credentials, local addresses and temporary media URLs', () => {
        for (const url of [
            null, true, '', 'javascript:alert(1)', '/trailer.mp4', 'http://example.org/preview.mp4',
            'https://youtube.com.example.org/watch?v=abcdeFGH_12', 'https://youtu.be/short',
            'https://vimeo.com/1234/abc', 'https://player.vimeo.com/video/123?h=bad',
            'https://example.org/watch?file=movie.mp4', 'https://example.org/preview.mp4?token=private',
            'https://127.0.0.1/preview.mp4', 'https://[::1]/preview.mp4', 'https://localhost/preview.mp4',
            'https://localhost./trailer.mp4', 'https://files.local./trailer.mp4', 'https://host.example/t.mp4?api_key=private',
            'https://host.example/t.mp4?auth=private', 'https://host.example/t.mp4?X-Amz-Signature=private',
            'https://artist@example.org/clip.mp4', 'https://example.org:8080/a.mp4', 'https://example.org/' + 'a'.repeat(2048) + '.mp4',
        ]) expect(parseTrailer(url)).toBeNull();
    });
});
