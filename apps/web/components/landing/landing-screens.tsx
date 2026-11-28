import { Check, CreditCard, Link2, Lock, Maximize, Pause, Play } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { LandingCopy } from './landing-copy';

/*
 * Templates of the real product screens, drawn in HTML for the landing. They are decorative: every one is
 * aria-hidden and the captions around them carry the meaning. They show placeholders only ("Your film's
 * title", "Artist name", "Price you set"), never a work, an artist, a price figure or a count.
 */

const mono = 'font-landing-mono';

/** A note pinned to the hero template, explaining one part of the screening page. */
function Pin({ children, className }: { children: React.ReactNode; className?: string }) {
    return (
        <span className={cn(mono, 'pointer-events-none absolute z-10 whitespace-nowrap rounded-full bg-link px-2.5 py-1.5 text-[11px] leading-none text-white shadow-[0_10px_24px_-10px_rgba(47,69,255,0.7)] sm:px-3 sm:text-xs', className)}>
            {children}
        </span>
    );
}

/** The player frame. In the hero it is also the slot a promo video can later fill, at the same size. */
function PlayerFrame({ kind, title, code, time, pin, compact = false }: {
    kind: string; title: string; code: string; time: string; pin?: string; compact?: boolean;
}) {
    return (
        <div data-video-slot={compact ? undefined : 'hero'} className="relative aspect-video overflow-hidden rounded-[10px] border border-screen-line bg-screen-2">
            <div className="absolute inset-0 bg-[radial-gradient(120%_90%_at_20%_100%,rgba(255,255,255,0.06),transparent_60%)]" />
            <span className={cn(mono, 'absolute left-3.5 top-3 text-[11px] text-screen-mute sm:left-4 sm:top-3.5 sm:text-xs')}>{kind}</span>
            {pin && <Pin className="right-3 top-2.5 sm:right-3.5 sm:top-3">{pin}</Pin>}
            <span className={cn(mono, 'absolute right-3.5 text-[10px] text-white/45 sm:right-4 sm:text-[11px]', pin ? 'top-1/3' : 'top-3 sm:top-3.5')}>{code}</span>
            <div className="absolute inset-x-3.5 bottom-3 sm:inset-x-4 sm:bottom-3.5">
                <p className={cn('mb-2.5 font-semibold leading-[0.95] tracking-[-0.03em] text-zinc-100 [font-stretch:82%] sm:mb-3', compact ? 'text-2xl' : 'text-[clamp(1.6rem,3.4vw,2.9rem)]')}>{title}</p>
                <div className={cn(mono, 'flex items-center gap-2.5 text-[11px] text-zinc-300')}>
                    {compact ? <Pause className="size-3.5 fill-zinc-100 stroke-none" /> : <Play className="size-3.5 fill-zinc-100 stroke-none" />}
                    <span>{time}</span>
                    <span className="relative h-[3px] flex-1 overflow-hidden rounded-full bg-white/15">
                        <span className={cn('absolute inset-y-0 left-0 rounded-full bg-zinc-100', compact ? 'w-1/3' : 'w-0')} />
                    </span>
                    <Maximize className="size-3.5 text-zinc-300" />
                </div>
            </div>
        </div>
    );
}

/** The hero: a work's screening page as the artist's audience opens it. */
export function ScreeningTemplate({ copy }: { copy: LandingCopy['template'] }) {
    const { ticket } = copy;
    return (
        <figure className="m-0 min-w-0">
            <figcaption className={cn(mono, 'mb-4 flex items-center gap-2.5 text-[12.5px] text-ink-3')}>
                <span aria-hidden="true" className="h-px w-[18px] bg-current" />
                {copy.caption}
            </figcaption>
            <div aria-hidden="true" className="lp-rise relative overflow-hidden rounded-2xl border border-[#1d1d21] bg-ink text-zinc-100 shadow-[0_50px_90px_-40px_rgba(12,14,40,0.55),0_24px_40px_-24px_rgba(12,14,40,0.35)]">
                <div className="relative flex h-[42px] items-center gap-[7px] border-b border-[#222226] bg-[#141416] px-3.5">
                    <i className="size-[11px] rounded-full bg-[#2c2c31]" /><i className="size-[11px] rounded-full bg-[#2c2c31]" /><i className="size-[11px] rounded-full bg-[#2c2c31]" />
                    <span className={cn(mono, 'absolute left-1/2 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-lg border border-[#26262a] bg-ink px-3.5 py-[7px] text-xs leading-none text-screen-mute')}>
                        <Lock className="size-[11px]" />{copy.url}
                    </span>
                </div>
                <Pin className="left-1/2 top-[50px] -translate-x-1/2">{copy.pins.url}</Pin>
                <div className="px-3.5 pb-4 pt-12 sm:px-[22px] sm:pb-[22px]">
                    <div className="mb-4 flex items-center justify-between">
                        <span className="font-brand text-base font-bold leading-none tracking-[-0.035em]">youtick</span>
                        <span className="rounded-[7px] border border-screen-line px-2.5 py-[7px] text-[12.5px] leading-none text-zinc-300">{copy.account}</span>
                    </div>
                    <PlayerFrame kind={copy.kind} title={copy.title} code={copy.code} time={copy.time} pin={copy.pins.frame} />
                    <div className="mt-4 grid gap-4 sm:mt-[18px] sm:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] sm:gap-5">
                        <div>
                            <p className={cn(mono, 'mb-2.5 text-xs leading-none text-screen-mute')}>{copy.kind}</p>
                            <p className="text-[22px] font-semibold leading-[1.15] tracking-[-0.02em]">{copy.title}</p>
                            <p className="mt-1.5 text-[15px] text-screen-mute">{copy.artist}</p>
                            <ul className="mt-4 grid gap-2.5 border-t border-screen-line pt-3.5">
                                {copy.terms.map((term) => (
                                    <li key={term} className="flex items-center gap-2.5 text-[13px] leading-tight text-zinc-300">
                                        <Check className="size-3.5 shrink-0 text-screen-mute" />{term}
                                    </li>
                                ))}
                            </ul>
                        </div>
                        <div className="relative rounded-[11px] border border-screen-line bg-screen-3 p-3.5">
                            <Pin className="-top-3.5 right-3.5">{copy.pins.ticket}</Pin>
                            <div className="mb-3 flex items-center justify-between gap-2.5 text-sm">
                                <span>{ticket.label}</span>
                                {ticket.mode === 'pay' ? (
                                    <span className={cn(mono, 'whitespace-nowrap rounded-md border border-dashed border-[#5a5a63] px-2 py-1.5 text-xs leading-none text-zinc-200')}>{ticket.value}</span>
                                ) : (
                                    <span className="inline-flex items-center gap-1.5 text-[13px] text-zinc-200"><Check className="size-3.5 text-near-green" />{ticket.value}</span>
                                )}
                            </div>
                            <div className="mb-3 flex gap-2.5 text-[12.5px] leading-snug text-screen-mute">
                                {ticket.mode === 'pay' && <span className="mt-0.5 size-3.5 shrink-0 rounded-[3px] border border-[#5a5a63]" />}
                                <span>{ticket.line}</span>
                            </div>
                            <span className="flex h-[42px] items-center justify-center gap-2 rounded-lg bg-zinc-50 text-sm font-semibold text-ink">
                                {ticket.mode === 'pay' ? <CreditCard className="size-4" /> : <Play className="size-3.5 fill-ink stroke-none" />}
                                {ticket.action}
                            </span>
                            <p className="mt-2.5 text-center text-xs text-screen-mute">{ticket.note}</p>
                        </div>
                    </div>
                </div>
            </div>
        </figure>
    );
}

function LinkChip({ children, light = false }: { children: React.ReactNode; light?: boolean }) {
    return (
        <span className={cn(mono, 'inline-flex min-w-0 items-center gap-1.5 rounded-lg bg-link font-medium leading-none text-white', light ? 'px-2.5 py-2 text-[11.5px]' : 'flex-1 px-3 py-2.5 text-xs')}>
            <Link2 className="size-3.5 shrink-0" /><span className="truncate">{children}</span>
        </span>
    );
}

/** Stop 1: the artist's upload, published, with the screening link. */
export function UploadScreen({ copy }: { copy: LandingCopy['how']['upload'] }) {
    return (
        <div aria-hidden="true" className="flex h-full flex-col rounded-2xl border border-[#1d1d21] bg-ink p-5 text-zinc-100">
            <p className="mb-3.5 flex items-center justify-between text-[15px] font-semibold">
                {copy.title}<span className={cn(mono, 'text-xs font-normal text-screen-mute')}>{copy.status}</span>
            </p>
            {copy.fields.map((field) => (
                <div key={field.label} className="mb-2 flex items-center justify-between gap-2.5 rounded-[9px] border border-screen-line bg-screen-2 px-3 py-[11px] text-[13.5px]">
                    <span className="text-[12.5px] text-screen-mute">{field.label}</span>
                    {field.tone === 'placeholder' ? (
                        <span className={cn(mono, 'rounded-md border border-dashed border-[#5a5a63] px-2 py-1 text-xs leading-none')}>{field.value}</span>
                    ) : (
                        <span className={cn('inline-flex min-w-0 items-center gap-1.5', field.tone === 'done' && cn(mono, 'text-xs'))}>
                            <span className="truncate">{field.value}</span>{field.tone === 'done' && <Check className="size-3.5 shrink-0" />}
                        </span>
                    )}
                </div>
            ))}
            <p className="mb-2.5 mt-auto flex items-center gap-2 pt-3 text-[12.5px] text-screen-mute"><i className="size-[7px] rounded-full bg-near-green" />{copy.published}</p>
            <div className="flex"><LinkChip>{copy.link}</LinkChip></div>
        </div>
    );
}

/** Stop 2: the link where the artist's audience already is. Neutral surfaces, no third-party marks. */
export function ShareScreen({ copy }: { copy: LandingCopy['how']['share'] }) {
    const card = 'rounded-xl border border-hairline bg-white px-3.5 py-3';
    const meta = cn(mono, 'mb-2 text-[11.5px] leading-none text-ink-3');
    return (
        <div aria-hidden="true" className="flex h-full flex-col justify-center gap-2.5 rounded-2xl bg-band p-[18px] text-ink">
            <div className={card}>
                <p className={meta}>{copy.newsletter.meta}</p>
                <p className="mb-2.5 text-[14.5px] font-semibold">{copy.newsletter.subject}</p>
                <LinkChip light>{copy.newsletter.link}</LinkChip>
            </div>
            <div className={card}>
                <p className={meta}>{copy.message.meta}</p>
                <div className="inline-block max-w-full rounded-[14px_14px_14px_4px] bg-[#e9e9ec] px-3 py-2.5 text-[13.5px]">
                    {copy.message.text}
                    <div className="mt-2 flex items-center gap-2.5 rounded-[9px] border border-hairline bg-white py-1.5 pl-1.5 pr-2.5">
                        <i className="size-[30px] shrink-0 rounded-md bg-ink" />
                        <div className="min-w-0">
                            <b className="block font-brand text-xs leading-tight tracking-[-0.03em]">youtick</b>
                            <span className="block truncate text-[12.5px] text-ink-2">{copy.message.card}</span>
                        </div>
                    </div>
                </div>
            </div>
            <div className={cn(card, 'flex items-center justify-between gap-2.5')}>
                <p className={cn(meta, 'mb-0')}>{copy.profile.meta}</p>
                <span className="truncate rounded-full border-[1.5px] border-ink px-3 py-1.5 text-[13px] font-semibold">{copy.profile.button}</span>
            </div>
        </div>
    );
}

/** Stop 3: the viewer's player, with the ticket code shown over the picture. */
export function WatchScreen({ copy }: { copy: LandingCopy['how']['watch'] }) {
    return (
        <div aria-hidden="true" className="flex h-full flex-col justify-center rounded-2xl border border-[#1d1d21] bg-ink p-3.5 text-zinc-100">
            <PlayerFrame kind={copy.kind} title={copy.title} code={copy.code} time={copy.time} compact />
            <p className="mt-3.5 text-[12.5px] leading-snug text-screen-mute">{copy.note}</p>
        </div>
    );
}
