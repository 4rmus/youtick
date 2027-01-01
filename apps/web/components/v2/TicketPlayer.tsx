'use client';

import { useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Loader2, Maximize, Minimize, Play, RotateCcw, RotateCw, Ticket } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { V2_MEDIA_CONFIG } from '@/lib/constants';
import { playerCopy, playerLanguage, playerTime, subscribePlayerLanguage } from '@/lib/player-copy';
import { DEVICE_LINK_ENABLED } from '@/lib/v2/devices';
import { isTransientPlaybackError, requestPlaybackV3Token, type PlaybackSource, type PlaybackV3Token } from '@/lib/v2/playback';
import { createStreamHlsConfig, isStreamAuthFailure, reloadStreamSource, startPlaybackRenewal } from '@/lib/v2/stream-playback';
import { watermarkCode, watermarkPosition, watermarkSlot, WATERMARK_MOVE_MS } from '@/lib/v2/watermark';

const REFRESH_BEFORE_EXPIRY_MS = 60_000;
const control = 'inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-indigo-300 disabled:opacity-50';

const ticketCopy = {
    en: {
        first: 'Starting playback uses your ticket. You can watch again while the title is on youtick. You can still report technical problems or content that differs from the description.',
        code: (value: string) => `Your ticket code ${value} is shown over the video while it plays.`,
        pending: 'Your ticket is still being confirmed. Please try again in a moment.',
        denied: DEVICE_LINK_ENABLED
            ? 'This device may no longer be linked. Reload the page and choose “Link this device and watch”.'
            : 'This ticket cannot be played on this device.',
        expired: 'Your viewing session ended. Try again to continue.',
    },
    tr: {
        first: 'İlk oynatmada biletin kullanılmış sayılır. Eser yayında kaldıkça tekrar izleyebilirsin. Teknik sorunları veya tanıtımdan farklı içerikleri yine de bildirebilirsin.',
        code: (value: string) => `Bilet kodun (${value}) video oynarken ekranda görünür.`,
        pending: 'Biletin doğrulanıyor. Biraz sonra tekrar dene.',
        denied: DEVICE_LINK_ENABLED
            ? 'Bu cihazın bağlantısı sona ermiş olabilir. Sayfayı yenileyip “Bu cihazı bağla ve izle” seçeneğini kullan.'
            : 'Bu biletle bu cihazda izleyemiyorsun.',
        expired: 'İzleme oturumun sona erdi. Devam etmek için tekrar dene.',
    },
};

/** Only an explicit Play can request the first token, which marks the ticket watched. */
export function TicketPlayer(props: PlaybackSource & {
    bridgeUrl: string; network: string; contractId: string; firstPlay: boolean;
    title?: string; cover?: ReactNode; onTicketChange?: () => void; onActiveChange?: (active: boolean) => void;
}) {
    const language = useSyncExternalStore(subscribePlayerLanguage, playerLanguage, () => 'en' as const);
    const copy = playerCopy[language];
    const ticket = ticketCopy[language];
    const notice = useId();
    const [state, setState] = useState<'idle' | 'loading' | 'active' | 'error'>(props.studio ? 'loading' : 'idle');
    const [error, setError] = useState('');
    const [buffering, setBuffering] = useState(false);
    const [blocked, setBlocked] = useState(false);
    const [started, setStarted] = useState(false);
    const [retryAt, setRetryAt] = useState(0);
    const [rate, setRate] = useState(1);
    const videoRef = useRef<HTMLVideoElement>(null);
    const frameRef = useRef<HTMLDivElement>(null);
    const [slot, setSlot] = useState(() => watermarkSlot(Date.now()));
    const [fullscreen, setFullscreen] = useState(false);
    const mark = props.studio ? props.studio.creatorId : props.ticketId;
    const code = watermarkCode(mark);
    const position = watermarkPosition(mark, slot);
    const cleanup = useRef<(() => void) | null>(null);
    const attemptRef = useRef(0);
    const active = state === 'active';
    const { onActiveChange } = props;
    useEffect(() => {
        if (!active) return;
        onActiveChange?.(true);
        return () => onActiveChange?.(false);
    }, [active, onActiveChange]);
    const firstPlay = !props.studio && props.firstPlay && !started;

    // A Studio player mounts only in response to the artist's explicit Watch action.
    const startPreview = useEffectEvent(() => { if (props.studio) void start(); });
    useEffect(() => { startPreview(); }, []);

    useEffect(() => () => {
        attemptRef.current += 1;
        cleanup.current?.();
        cleanup.current = null;
    }, []);
    useEffect(() => {
        if (!active) return;
        const timer = setInterval(() => setSlot(watermarkSlot(Date.now())), WATERMARK_MOVE_MS / 6);
        return () => clearInterval(timer);
    }, [active]);
    useEffect(() => {
        const update = () => setFullscreen(document.fullscreenElement === frameRef.current);
        document.addEventListener('fullscreenchange', update);
        return () => document.removeEventListener('fullscreenchange', update);
    }, []);

    // Keep the full video height in landscape. Touch, mouse and keyboard all reveal the toolbar.
    useEffect(() => {
        if (!fullscreen || !active) return;
        const frame = frameRef.current!;
        const video = videoRef.current!;
        let timer: ReturnType<typeof setTimeout>;
        const reveal = () => {
            clearTimeout(timer);
            delete frame.dataset.idle;
            if (!video.paused) timer = setTimeout(() => {
                if (!frame.querySelector('button:focus-visible, select:focus')) frame.dataset.idle = 'true';
            }, 2500);
        };
        const events = new AbortController();
        for (const name of ['pointermove', 'pointerdown', 'keydown', 'focusin', 'focusout', 'play', 'pause']) {
            frame.addEventListener(name, reveal, { capture: true, signal: events.signal });
        }
        reveal();
        return () => {
            clearTimeout(timer);
            delete frame.dataset.idle;
            events.abort();
        };
    }, [fullscreen, active]);

    // Keep the moving overlay visible in full screen.
    function toggleFullscreen() {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
        else void frameRef.current?.requestFullscreen().catch(() => undefined);
    }

    function jump(seconds: number) {
        const video = videoRef.current;
        if (video && Number.isFinite(video.duration)) {
            video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + seconds));
        }
    }

    async function start() {
        const attempt = ++attemptRef.current;
        const stale = () => attempt !== attemptRef.current;
        const video = videoRef.current!;
        setState('loading');
        setBlocked(false);
        setBuffering(false);
        setError('');
        const fail = (message: string) => {
            if (stale()) return;
            attemptRef.current += 1;
            if (video.currentTime > 0 && !video.ended) setRetryAt(video.currentTime);
            cleanup.current?.();
            cleanup.current = null;
            if (document.fullscreenElement === frameRef.current) void document.exitFullscreen().catch(() => undefined);
            setState('error');
            setError(message);
        };
        const events = new AbortController();
        cleanup.current = () => events.abort();
        const request = (phase: 'start' | 'renewal') => requestPlaybackV3Token({
            ...props, origin: window.location.origin, signal: events.signal, phase,
        }).catch(error => {
            if (!props.studio && !stale() && error instanceof Error && error.message === 'playback_denied') props.onTicketChange?.();
            throw error;
        });
        try {
            // Check the browser before spending the first play.
            const { default: Hls } = await import('hls.js');
            if (stale()) return;
            const native = !Hls.isSupported();
            if (native && !video.canPlayType('application/vnd.apple.mpegurl')) return fail(copy.unsupported);
            const access: PlaybackV3Token = await request('start');
            if (stale()) return;
            // The first token follows mark_watched. Refresh the library from Market, not on Watch.
            if (firstPlay) props.onTicketChange?.();
            setStarted(true);
            const hls = native ? null : new Hls(createStreamHlsConfig(V2_MEDIA_CONFIG.streamCustomerCode));
            const play = () => void video.play().catch((reason) => {
                if (stale() || reason?.name === 'AbortError') return;
                if (reason?.name === 'NotAllowedError') setBlocked(true);
                else fail(copy.unavailable);
            });
            const loadNative = (next: PlaybackV3Token, time: number, playing: boolean) => {
                if (time > 0) video.addEventListener('loadedmetadata', () => {
                    video.currentTime = time;
                }, { once: true, signal: events.signal });
                video.src = next.hlsUrl;
                video.load();
                // Some mobile browsers defer metadata until play() starts the load.
                if (playing) play();
            };
            const renewal = startPlaybackRenewal({
                initial: access,
                request: () => request('renewal'),
                refreshBeforeExpiryMs: REFRESH_BEFORE_EXPIRY_MS,
                transient: isTransientPlaybackError,
                apply: (next) => {
                    if (!hls) loadNative(next, video.currentTime, !video.paused);
                    else reloadStreamSource(hls, video, next.hlsUrl, Hls.Events.MANIFEST_PARSED);
                },
                onFailed: () => fail(ticket.expired),
            });
            cleanup.current = () => {
                events.abort();
                renewal.stop();
                video.pause();
                hls?.destroy();
                video.removeAttribute('src');
                video.load();
            };
            video.addEventListener('error', () => fail(copy.unavailable), { signal: events.signal });
            video.defaultPlaybackRate = rate;
            video.playbackRate = rate;
            setState('active');
            setBuffering(true);
            if (hls) {
                hls.on(Hls.Events.FRAG_LOADED, () => renewal.fragmentLoaded());
                hls.on(Hls.Events.ERROR, (_event, data) => {
                    if (isStreamAuthFailure(data)) renewal.authFailure();
                    else if (data.fatal) fail(copy.unavailable);
                });
                if (retryAt > 0) hls.config.startPosition = retryAt;
                hls.loadSource(access.hlsUrl);
                hls.attachMedia(video);
                play();
            } else {
                loadNative(access, retryAt, true);
            }
        } catch (failure) {
            const reason = failure instanceof Error ? failure.message : '';
            fail(reason === 'playback_denied' ? (props.studio ? copy.accessError : ticket.denied)
                : !props.studio && reason === 'playback_pending' ? ticket.pending : copy.unavailable);
        }
    }

    return <div lang={language} className="w-full min-w-0 space-y-2">
        <div ref={frameRef} className="group relative flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-black [&:fullscreen]:rounded-none [&:fullscreen]:border-0">
            <div className={`relative grid min-h-0 place-items-center ${active ? 'aspect-video flex-1' : 'grow'}`}>
                <video ref={videoRef} aria-label={props.title} className="absolute inset-0 h-full w-full [&::-webkit-media-controls-fullscreen-button]:hidden" controls={active} playsInline
                    controlsList="nofullscreen noremoteplayback noplaybackrate" disablePictureInPicture disableRemotePlayback
                    onWaiting={() => setBuffering(true)} onCanPlay={() => setBuffering(false)}
                    onPlaying={() => { setBlocked(false); setBuffering(false); }} />
                {active ? <>
                    <div aria-hidden="true" className="pointer-events-none absolute select-none whitespace-nowrap rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] tracking-wider text-white/60 motion-safe:transition-all motion-safe:duration-1000 sm:text-sm"
                        style={{ top: !fullscreen && (blocked || buffering) ? '4px' : `clamp(${fullscreen ? 56 : 4}px, ${position.top}%, max(4px, 100% - 92px))`, left: `${position.left}%`, transform: `translateX(-${position.left}%)` }}>
                        youtick · {props.studio && 'Studio · '}{code}
                    </div>
                    {blocked ? <Button autoFocus className="relative min-h-11 rounded-full px-6" onClick={() => void videoRef.current?.play().catch(() => setBlocked(true))}>
                        <Play aria-hidden="true" />{copy.play}
                    </Button> : buffering && <div role="status" className="pointer-events-none relative flex items-center gap-2 rounded-full bg-black/80 px-4 py-2 text-sm">
                        <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />{copy.loading}
                    </div>}
                </> : <div className="relative isolate flex min-h-48 w-full flex-col items-center justify-center gap-4 bg-gradient-to-b from-slate-900 to-zinc-950 p-4 text-center sm:min-h-64 sm:p-6 lg:min-h-80">
                    {props.cover && <div className="absolute inset-0 -z-10">{props.cover}<div className="absolute inset-0 bg-black/75" /></div>}
                    {state === 'loading' ? <p role="status" className="flex items-center gap-2 text-sm text-zinc-200">
                        <Loader2 aria-hidden="true" className="size-5 motion-safe:animate-spin" />{copy.checking}
                    </p> : <>
                        {firstPlay && <p id={notice} className="max-w-sm text-sm leading-relaxed text-zinc-200">{ticket.first}</p>}
                        {error && <p role="alert" className="max-w-sm text-sm text-red-200">{error}</p>}
                        <Button autoFocus className="min-h-12 max-w-full whitespace-normal rounded-full px-6 text-base" aria-describedby={firstPlay ? notice : undefined} onClick={() => void start()}>
                            <Play className="fill-current" aria-hidden="true" />{retryAt > 0 ? `${copy.resume} ${playerTime(retryAt)}` : error ? copy.retry : copy.play}
                        </Button>
                    </>}
                </div>}
            </div>
            {active && <div className={`flex min-w-0 items-center gap-1 p-1 sm:px-3 ${fullscreen
                ? 'absolute inset-x-0 top-0 bg-gradient-to-b from-black/90 to-transparent motion-safe:transition-opacity group-data-[idle]:pointer-events-none group-data-[idle]:opacity-0'
                : 'bg-zinc-950'}`}>
                <button type="button" className={control} title={copy.back} aria-label={copy.back} onClick={() => jump(-10)}>
                    <RotateCcw aria-hidden="true" className="size-7 stroke-[1.5]" /><span aria-hidden="true" className="absolute text-[10px] font-semibold">10</span>
                </button>
                <button type="button" className={control} title={copy.forward} aria-label={copy.forward} onClick={() => jump(10)}>
                    <RotateCw aria-hidden="true" className="size-7 stroke-[1.5]" /><span aria-hidden="true" className="absolute text-[10px] font-semibold">10</span>
                </button>
                <label className="ml-auto flex min-w-0 items-center gap-2 text-sm text-zinc-300">
                    <span className="hidden sm:inline">{copy.speed}</span>
                    <select aria-label={copy.speed} className="h-11 rounded-lg bg-zinc-900 px-1 text-sm text-white" value={rate}
                        onChange={(event) => {
                            const speed = Number(event.target.value);
                            const video = videoRef.current!;
                            video.defaultPlaybackRate = video.playbackRate = speed;
                            setRate(speed);
                        }}>
                        {[0.75, 1, 1.25, 1.5, 2].map(value => <option key={value} value={value}>{value.toLocaleString(language)}×</option>)}
                    </select>
                </label>
                {document.fullscreenEnabled && <button type="button" className={control} aria-label={fullscreen ? copy.exitFullscreen : copy.fullscreen} onClick={toggleFullscreen}>
                    {fullscreen ? <Minimize aria-hidden="true" className="size-5" /> : <Maximize aria-hidden="true" className="size-5" />}
                </button>}
            </div>}
        </div>
        {!props.studio && <p className="flex items-start gap-2 text-xs leading-relaxed text-zinc-400">
            <Ticket aria-hidden="true" className="mt-0.5 size-4 shrink-0" />{ticket.code(code)}
        </p>}
    </div>;
}
