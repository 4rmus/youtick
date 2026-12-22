'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Pause, Play } from 'lucide-react';
import poster from './media/hero-poster.jpg';

/** The muted concert excerpt behind the hero (source: ./media/SOURCES.md). */
const HERO_VIDEO_SRC = '/brand/landing/hero.mp4';

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function subscribeToMotionPreference(onChange: () => void) {
    const query = window.matchMedia(REDUCED_MOTION);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
}

/** Whether the video may play: not under reduced motion and not with Save-Data on. False on the server. */
function playbackAllowed(): boolean {
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;
    return !window.matchMedia(REDUCED_MOTION).matches && !saveData;
}

/**
 * Background video of the landing hero. It is decorative (aria-hidden) and starts only from script, so it
 * never plays without JavaScript, under prefers-reduced-motion: reduce, or with Save-Data on; the poster
 * frame is then the hero picture. A visible button pauses and resumes it (WCAG 2.2.2), and it pauses while
 * off screen, in a hidden tab or behind the film dialog.
 */
export function HeroVideo({ labels, suspended }: { labels: { pause: string; play: string }; suspended: boolean }) {
    const video = useRef<HTMLVideoElement>(null);
    const [playing, setPlaying] = useState(false);
    const allowed = useSyncExternalStore(subscribeToMotionPreference, playbackAllowed, () => false);
    const [stopped, setStopped] = useState(false);

    useEffect(() => {
        const element = video.current;
        if (!element || !allowed || suspended) return;
        // React sets `muted` as a property only; set it before play() so mobile browsers allow the start.
        element.muted = true;
        let visible = true;
        const sync = () => {
            if (stopped || !visible || document.hidden) element.pause();
            else void element.play().catch(() => setPlaying(false));
        };
        const observer = new IntersectionObserver((entries) => { visible = entries[entries.length - 1].isIntersecting; sync(); }, { threshold: 0.1 });
        observer.observe(element);
        document.addEventListener('visibilitychange', sync);
        sync();
        return () => {
            observer.disconnect();
            document.removeEventListener('visibilitychange', sync);
            // Stops the loop when playback stops being allowed (reduced motion switched on) or on unmount.
            element.pause();
        };
    }, [allowed, stopped, suspended]);

    return (
        <>
            <video
                ref={video}
                aria-hidden="true"
                muted
                loop
                playsInline
                preload={allowed ? 'auto' : 'none'}
                poster={poster.src}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                className="absolute inset-x-0 top-0 h-[clamp(16rem,72vw,26rem)] w-full object-cover object-[30%_top] max-sm:mask-b-from-47% max-sm:mask-b-to-83% sm:left-[39%] sm:h-full sm:w-[61%] sm:object-[10%_top]"
            >
                {allowed && <source src={HERO_VIDEO_SRC} type="video/mp4" />}
            </video>
            {allowed && (
                <button
                    type="button"
                    onClick={() => {
                        // Follows what the viewer sees: if the browser refused to start the video, this press starts it.
                        const element = video.current;
                        if (!element) return;
                        if (playing) {
                            setStopped(true);
                        } else {
                            setStopped(false);
                            void element.play().catch(() => setPlaying(false));
                        }
                    }}
                    aria-label={playing ? labels.pause : labels.play}
                    className="absolute right-4 top-5 z-20 flex size-11 items-center justify-center rounded-full border border-white/25 bg-black/40 text-white backdrop-blur-sm transition-colors hover:bg-black/60 focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-white sm:bottom-10 sm:right-[max(2rem,calc((100vw-74rem)/2))] sm:top-auto"
                >
                    {playing ? <Pause className="size-4 fill-current stroke-none" /> : <Play className="size-4 fill-current stroke-none" />}
                </button>
            )}
        </>
    );
}
