'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, CheckCircle2, Clapperboard, CloudUpload, FileVideo, Loader2 } from 'lucide-react';
import artistPhoto from '@/components/landing/media/artist.jpg';
import { ScreenState } from '@/components/ScreenState';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FEATURE_FLAGS, NEAR_CONFIG, NEAR_NETWORK } from '@/lib/constants';
import { formatUsdc } from '@/lib/livepeer-publication';
import {
    LIVEPEER_SOURCE_ACCEPT,
    LivepeerAdmissionDeniedError,
    advanceLivepeerUploadDraftStage,
    cancelLivepeerUpload,
    clearLivepeerJobSessionKey,
    clearLivepeerUploadDraft,
    createLivepeerJobId,
    fingerprintLivepeerSource,
    forgetLivepeerUploadJob,
    heartbeatLivepeerUploadLease,
    livepeerSourceMaxBytes,
    livepeerUploadFeeUsdc,
    parseLivepeerPriceUsdc,
    preflightLivepeerUpload,
    requestLivepeerUploadIntent,
    uploadLivepeerSource,
    validateLivepeerSourceFile,
    writeLivepeerUploadDraft,
    type LivepeerAdmissionReason,
    type LivepeerUploadIntent,
} from '@/lib/livepeer-upload';
import { readAccessKey } from '@/lib/v2/near-reads';
import {
    authorizeV2PaidJob, awaitV2Publication, bridgeStatusProbe, MIN_TICKET_PRICE_USDC, prepareV2UploadResume, processingWaitMs, PROFILE_ID,
    MAX_TITLE_BYTES, TERMINAL_UPLOAD_STATES, terminalUploadErrorCode, UploadError, validUploadTitle, v2ProfileOf, v2UploadProfileHash, type ProcessingProbe,
} from '@/lib/v2/upload';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { SignedInBar, SignInPanel } from './SignInPanel';

const FORMATS = LIVEPEER_SOURCE_ACCEPT.replaceAll('.', '').toUpperCase().split(',').join(', ');
const MIN_PRICE = formatUsdc(String(MIN_TICKET_PRICE_USDC));

export function studioPrice(price: string): string | null {
    try {
        const amount = parseLivepeerPriceUsdc(price);
        return BigInt(amount) >= MIN_TICKET_PRICE_USDC ? amount : null;
    } catch {
        return null;
    }
}

function fileSize(bytes: number): string {
    if (bytes < 1000) return `${bytes} B`;
    const scale = bytes >= 1e9 ? 1e9 : bytes >= 1e6 ? 1e6 : 1e3;
    return `${Number((bytes / scale).toFixed(2))} ${scale === 1e9 ? 'GB' : scale === 1e6 ? 'MB' : 'KB'}`;
}

const ERRORS: Record<string, string> = {
    empty_file: 'This file is empty. Choose a video with content.',
    unsupported_video_type: 'This video format is not supported. Check the file type and extension.',
    source_limit_exceeded: 'This file is larger than the upload limit.',
    invalid_title: `Enter a title of up to ${MAX_TITLE_BYTES} bytes without control characters.`,
    invalid_ticket_price: `Enter ${MIN_PRICE} or more, with up to six decimal places. Use a decimal point, for example 7.50.`,
    insufficient_balance: 'Your youtick balance does not cover the upload fee.',
    near_auth_login_cancelled: 'The payment was not approved.',
    near_auth_access_denied: 'The payment was not approved.',
    approval_rejected: 'The payment was not approved. Please try again.',
    approval_expired: 'The approval expired. Please try again.',
    delegate_stale: 'The approval expired. Please try again.',
    identity_limit_reached: 'You have reached today’s upload limit.',
    daily_limit_reached: 'Uploads are paused for today. Please try again tomorrow.',
    rate_limited: 'Too many attempts. Please wait a minute and try again.',
    uploads_paused: 'Uploads are paused right now. Please try again later.',
    admission_closed: 'Your account is not open for uploads. Apply at youtick.net/apply or write to contact@youtick.net.',
    admission_denied: 'Uploads are busy right now. Please try again in a few minutes.',
    provider_admission_closed: 'Uploads are at capacity right now. Please try again later. No fee was taken.',
    media_provider_not_ready: 'Uploads are not available right now. No fee was taken; please try again later.',
    profile_not_allowed: 'This version of the app can no longer start uploads; reload or update. No fee was taken.',
    job_conflict: 'This upload id is already in use. Reload the page and start again.',
    upload_not_confirmed: 'The fee was returned, so no upload was created. Please try again.',
    upload_pending: 'Your payment is still being processed. Wait a minute, then use Resume.',
    livepeer_processing_timeout: 'The fee is paid and the video is still being processed. Leave this page and come back later; Resume shows where it stands.',
    livepeer_upload_expired: 'This upload expired before the video was processed. The fee is not refunded; start a new upload.',
    livepeer_provider_failed: 'The video could not be processed. The fee is not refunded; start a new upload with another file.',
    provider_recovery_not_ready: 'This upload cannot be resumed from here. Start a new upload.',
    livepeer_resume_required: 'This upload was already paid. Use Resume to continue it.',
    upload_cancel_denied: 'This upload can no longer be discarded: the video was already received, or the job has ended. Use Resume to see where it stands.',
    livepeer_already_published: 'This screening is already published.',
    livepeer_resume_file_mismatch: 'Choose the same file you started this upload with.',
    account_not_ready: 'Your youtick account is still being set up. Please try again in a minute.',
    popup_blocked: 'Your browser blocked the approval window. Allow pop-ups for this site and try again.',
};

/** Preflight refusals with a Bridge reason; any other reason keeps the `admission_denied` copy. */
const ADMISSION_ERRORS: Partial<Record<LivepeerAdmissionReason, string>> = {
    reservation_budget: 'Another upload is in progress on the platform. Please try again in a few minutes. No fee was taken.',
    active_upload: 'You already have an upload in progress. Finish it, or wait about 30 minutes after leaving it, before starting another. No fee was taken.',
    daily_limit: 'You have used today\'s upload attempts. Please try again after midnight UTC. No fee was taken.',
    capacity: 'Uploads are at capacity right now. Please try again in a few minutes. No fee was taken.',
};

/** Codes whose copy differs once the fee is paid (the upload intent and later). */
const PAID_ERRORS: Record<string, string> = {
    provider_admission_closed: 'Uploads are at capacity right now. Your fee is paid and this upload stays here; use Resume later.',
};

type Step = 'idle' | 'checking' | 'paying' | 'resuming' | 'uploading' | 'processing' | 'discarding' | 'published' | 'error';

export function uploadErrorMessage(error: unknown, feePaid = false): string {
    if (error instanceof LivepeerAdmissionDeniedError && error.reason && ADMISSION_ERRORS[error.reason]) {
        return ADMISSION_ERRORS[error.reason]!;
    }
    const code = error instanceof UploadError || error instanceof Error ? error.message : '';
    return (feePaid ? PAID_ERRORS[code] : undefined) ?? ERRORS[code]
        ?? `The upload did not complete (${code || 'unknown'}). Nothing was published; please try again.`;
}

export function UploadForm() {
    const { config, session, view } = useNearAuthV2();
    const signedIn = session.status === 'signed_in';
    const [file, setFile] = useState<File | null>(null);
    const [title, setTitle] = useState('');
    const [price, setPrice] = useState(MIN_PRICE);
    const [step, setStep] = useState<Step>('idle');
    const [progress, setProgress] = useState(0);
    const [error, setError] = useState('');
    const [jobId, setJobId] = useState<string | null>(null);
    const [resumable, setResumable] = useState(false);
    const operation = useRef<AbortController | null>(null);
    useEffect(() => () => operation.current?.abort(), []);

    const balance = useQuery({
        queryKey: ['v2UsdcBalance', signedIn ? session.accountId : null],
        queryFn: () => view<string>(NEAR_CONFIG.usdcContractId, 'ft_balance_of', { account_id: (session as { accountId: string }).accountId }),
        enabled: signedIn,
    });
    const source = file && validateLivepeerSourceFile(file);
    const fee = file && source?.ok ? livepeerUploadFeeUsdc(file.size) : null;
    const availableBalance = balance.isError ? undefined : balance.data;
    const enough = fee !== null && availableBalance !== undefined && BigInt(availableBalance) >= BigInt(fee);
    const priceUsdc = studioPrice(price);
    const titleBytes = new TextEncoder().encode(title.trim()).length;
    const titleValid = validUploadTitle(title);
    const ready = enough && titleValid && priceUsdc !== null;

    // The V1 upload client signs its Bridge envelopes with NEAR_CONFIG.marketContractId; V2 uploads
    // need that to be Market V2, which the V2 web environment sets.
    const configured = FEATURE_FLAGS.enablePaidMediaLivepeerV1 && NEAR_CONFIG.marketContractId === config.marketContractId;

    const fail = useCallback((reason: unknown, feePaid = false) => {
        setStep('error');
        setError(uploadErrorMessage(reason, feePaid));
    }, []);

    /** The Bridge state probe of the processing wait, for the file this tab holds. */
    const probeFor = useCallback(async (accountId: string, activeJobId: string, profileConfigSha256: string): Promise<ProcessingProbe> => {
        if (!file) throw new UploadError('empty_file');
        const source = validateLivepeerSourceFile(file);
        if (!source.ok) throw new UploadError(source.error);
        return bridgeStatusProbe({
            accountId, jobId: activeJobId, expectedSourceBytes: file.size, sourceFingerprintSha256: await fingerprintLivepeerSource(file),
            sourceType: source.sourceType, profileConfigSha256,
        });
    }, [file]);

    /**
     * Media processing and the Bridge's on-chain publication; the chain is the only source of truth,
     * the Bridge is asked only whether the job ended. A job that ended is over: the next attempt is a new job.
     */
    const awaitPublication = useCallback(async (accountId: string, activeJobId: string, controller: AbortController, waitMs: number, probe: ProcessingProbe) => {
        setProgress(100);
        setStep('processing');
        try {
            await awaitV2Publication({ accountId, jobId: activeJobId, waitMs, probe, signal: controller.signal });
        } catch (reason) {
            if (reason instanceof UploadError && reason.message !== 'livepeer_processing_timeout') {
                setResumable(false);
                setJobId(null);
            }
            // On the timeout the fee stays paid and the job stays resumable; only this page stops waiting.
            throw reason;
        }
        clearLivepeerUploadDraft(accountId);
        clearLivepeerJobSessionKey(accountId, activeJobId);
        forgetLivepeerUploadJob(accountId, activeJobId);
        setResumable(false);
        setStep('published');
    }, []);

    const transfer = useCallback(async (
        accountId: string, activeJobId: string, intent: LivepeerUploadIntent, controller: AbortController, waitMs: number, probe: ProcessingProbe,
    ) => {
        if (!file) throw new UploadError('empty_file');
        setStep('uploading');
        advanceLivepeerUploadDraftStage(accountId, activeJobId, 'uploading');
        await uploadLivepeerSource(file, intent, {
            signal: controller.signal,
            onProgress: (sent, total) => { if (!controller.signal.aborted) setProgress(total > 0 ? Math.min(99, Math.floor(sent / total * 100)) : 0); },
            heartbeat: () => heartbeatLivepeerUploadLease({ accountId, intent, signal: controller.signal }),
        });
        controller.signal.throwIfAborted();
        advanceLivepeerUploadDraftStage(accountId, activeJobId, 'provider_processing');
        await awaitPublication(accountId, activeJobId, controller, waitMs, probe);
    }, [file, awaitPublication]);

    async function start() {
        if (!signedIn || !file || !source?.ok || !ready || !priceUsdc || resumable || operation.current) return;
        // Opened in the click handler so the browser does not block the approval window.
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) return fail(new UploadError('popup_blocked'));
        const controller = new AbortController();
        operation.current = controller;
        setError('');
        setProgress(0);
        const accountId = session.accountId;
        let feePaid = false;
        try {
            setStep('checking');
            const activeJobId = jobId ?? createLivepeerJobId();
            setJobId(activeJobId);
            writeLivepeerUploadDraft(accountId, {
                schema: 'youtick.livepeer-ui-draft.v2', stage: 'payment_pending', jobId: activeJobId, title: title.trim(), price,
                sourceBytes: file.size, sourceName: file.name, sourceLastModified: file.lastModified,
                sourceFingerprintSha256: await fingerprintLivepeerSource(file),
            });
            await preflightLivepeerUpload({ accountId, jobId: activeJobId, generation: 1, expectedSourceBytes: file.size });
            setStep('paying');
            const paid = await authorizeV2PaidJob({
                config, usdcContractId: NEAR_CONFIG.usdcContractId, session: { accountId, publicKey: session.publicKey },
                jobId: activeJobId, title, priceUsdc, expectedSourceBytes: file.size, popup, redirectUri: window.location.origin,
                deps: { view, accessKey: readAccessKey }, signal: controller.signal,
            });
            feePaid = true;
            setResumable(true);
            advanceLivepeerUploadDraftStage(accountId, activeJobId, 'authorized');
            void balance.refetch();
            const intent = await requestLivepeerUploadIntent({
                accountId, jobId: activeJobId, generation: 1, expectedSourceBytes: file.size,
                sourceFingerprintSha256: await fingerprintLivepeerSource(file), sourceType: source.sourceType, signal: controller.signal,
                // The hash the chain job carries (a reused job keeps its own).
                profileId: PROFILE_ID, profileConfigSha256: paid.profileConfigSha256,
            });
            await transfer(accountId, activeJobId, intent, controller, processingWaitMs(v2ProfileOf(paid.profileConfigSha256)),
                await probeFor(accountId, activeJobId, paid.profileConfigSha256));
        } catch (reason) {
            if (!popup.closed) popup.close();
            if (!controller.signal.aborted) fail(reason, feePaid);
        } finally {
            if (operation.current === controller) operation.current = null;
        }
    }

    /**
     * Gives up a paid upload that cannot continue. The Bridge deletes the host upload and frees the
     * platform's upload slot at once instead of holding it until the lease lapses; the fee stays spent.
     * Refused once the video was received (then Resume follows the publication) or the job has ended.
     */
    async function discard() {
        if (!signedIn || !jobId || operation.current) return;
        const controller = new AbortController();
        operation.current = controller;
        const accountId = session.accountId;
        const activeJobId = jobId;
        setError('');
        setStep('discarding');
        try {
            await cancelLivepeerUpload({ accountId, jobId: activeJobId, generation: 1, signal: controller.signal });
        } catch (reason) {
            // The job stays resumable; the message says what Resume would show.
            if (!controller.signal.aborted) fail(reason, true);
            return;
        } finally {
            if (operation.current === controller) operation.current = null;
        }
        clearLivepeerUploadDraft(accountId);
        clearLivepeerJobSessionKey(accountId, activeJobId);
        forgetLivepeerUploadJob(accountId, activeJobId);
        setResumable(false);
        setJobId(null);
        setProgress(0);
        setStep('idle');
    }

    async function resume() {
        if (!signedIn || !file || !jobId || operation.current) return;
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) return fail(new UploadError('popup_blocked'));
        const controller = new AbortController();
        operation.current = controller;
        setError('');
        setStep('resuming');
        try {
            const result = await prepareV2UploadResume({
                config, session: { accountId: session.accountId, publicKey: session.publicKey }, jobId, file, popup,
                redirectUri: window.location.origin, deps: { view, accessKey: readAccessKey }, signal: controller.signal,
            });
            // The resume path does not surface the job's hash, so the wait follows this build's profile;
            // the probe takes the hash from the chain job it reads.
            const waitMs = processingWaitMs();
            const probe = await probeFor(session.accountId, jobId, v2UploadProfileHash());
            if ('state' in result) {
                if (result.state === 'ONCHAIN_PUBLISHED') {
                    await awaitPublication(session.accountId, jobId, controller, waitMs, probe);
                } else if (TERMINAL_UPLOAD_STATES.includes(result.state)) {
                    // Nothing more can happen on this job; the next attempt is a new job.
                    setResumable(false);
                    setJobId(null);
                    throw new UploadError(terminalUploadErrorCode(result.state));
                } else {
                    // Source received; only media processing and the Bridge's publication remain.
                    await awaitPublication(session.accountId, jobId, controller, waitMs, probe);
                }
            } else {
                await transfer(session.accountId, jobId, result, controller, waitMs, probe);
            }
        } catch (reason) {
            if (!popup.closed) popup.close();
            // A resumed upload was paid for.
            if (!controller.signal.aborted) fail(reason, true);
        } finally {
            if (operation.current === controller) operation.current = null;
        }
    }

    if (!configured) {
        return <ScreenState icon={<Clapperboard className="h-7 w-7" />} title="Uploads are not open here"
            description="This environment is not configured for V2 uploads." />;
    }
    if (!signedIn) {
        return <Card className="mx-auto grid max-w-4xl overflow-hidden rounded-2xl md:grid-cols-2">
            <Image src={artistPhoto} alt="" className="aspect-video w-full object-cover object-left md:h-full" />
            <div className="min-w-0 space-y-5 self-center p-5 sm:p-9 md:py-14">
                <p className="flex items-center gap-2 text-sm font-medium text-indigo-200"><Clapperboard aria-hidden="true" className="size-5" />Creator studio</p>
                <h1 className="text-3xl font-semibold tracking-tight">Upload a screening</h1>
                <p className="leading-relaxed text-zinc-300">Choose a video and set your ticket price. You’ll see the upload fee before you approve it.</p>
                <div className="[&_button]:min-h-12 [&_button]:w-full [&_button]:whitespace-normal [&_button]:rounded-full"><SignInPanel /></div>
                <p className="text-sm text-zinc-400">Need creator access? <Link href="/apply" className="text-white underline underline-offset-4">Apply as an artist</Link></p>
            </div>
        </Card>;
    }
    if (step === 'published') {
        return <ScreenState tone="success" icon={<CheckCircle2 className="size-7" />} title="Your screening is published"
            description="Open the ticket page to check how your screening appears.">
            <p className="text-xl font-semibold [overflow-wrap:anywhere]">{title.trim()}</p>
            <Button asChild className="mt-6 min-h-12 rounded-full"><Link href={`/tickets/buy?publication=${encodeURIComponent(jobId ?? '')}`}>Open the ticket page <ArrowUpRight /></Link></Button>
        </ScreenState>;
    }

    const busy = step !== 'idle' && step !== 'error';
    const locked = busy || resumable;
    const field = 'min-h-12 w-full rounded-xl border border-white/40 bg-black/50 px-4 py-3 text-base focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:text-zinc-400';
    const action = 'min-h-12 w-full gap-2 whitespace-normal rounded-full px-5 text-base font-semibold';
    return <div className="mx-auto max-w-5xl space-y-4 sm:space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
            <p className="hidden items-center gap-2 text-sm font-medium text-indigo-200 sm:inline-flex"><Clapperboard aria-hidden="true" className="size-5" />Creator studio</p>
            <div className="min-w-0 max-sm:w-full max-sm:[&_span]:text-xs [&_button]:min-h-11 [&_code]:break-all"><SignedInBar busy={busy} /></div>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Upload a screening</h1>
        <div className="grid items-start gap-4 sm:gap-6 lg:grid-cols-[1.4fr_1fr] lg:gap-10">
            <div className="min-w-0 space-y-4 sm:space-y-5">
                <div>
                    <label className="relative flex min-h-28 flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-indigo-300/60 bg-indigo-400/[0.06] p-4 text-center focus-within:ring-2 focus-within:ring-indigo-300 hover:border-indigo-200 sm:min-h-48 sm:gap-2 sm:p-5">
                        <input type="file" aria-label="Video file" aria-describedby="studio-formats" accept={LIVEPEER_SOURCE_ACCEPT} disabled={locked}
                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
                            onChange={(event) => { setFile(event.target.files?.[0] ?? null); setError(''); }} />
                        {file ? <FileVideo className="size-7 text-indigo-300" aria-hidden="true" /> : <CloudUpload className="size-8 text-indigo-300" aria-hidden="true" />}
                        <span className="max-w-full text-lg font-semibold [overflow-wrap:anywhere]">{file ? file.name : 'Choose a video'}</span>
                        {file && <span className="text-sm text-zinc-300">{fileSize(file.size)}{!locked && <span className="ml-3 underline underline-offset-4">Change file</span>}</span>}
                        <span id="studio-formats" className={source?.ok ? 'sr-only sm:not-sr-only sm:text-sm sm:text-zinc-400' : 'text-sm text-zinc-400'}>{FORMATS} · Up to {fileSize(livepeerSourceMaxBytes())}</span>
                    </label>
                    {source && !source.ok && <p role="alert" className="mt-2 text-sm text-red-300">{ERRORS[source.error]}</p>}
                </div>
                <div>
                    <div className="mb-2 flex items-baseline justify-between gap-3">
                        <label htmlFor="studio-title" className="font-medium">Screening title</label>
                        <span className="text-sm tabular-nums text-zinc-400">{titleBytes} / {MAX_TITLE_BYTES} bytes</span>
                    </div>
                    <input id="studio-title" className={field} value={title} disabled={locked} required placeholder="As it will appear on the ticket"
                        aria-invalid={!!title && !titleValid} onChange={(event) => { setTitle(event.target.value); setError(''); }} />
                    {title && !titleValid && <p role="alert" className="mt-2 text-sm text-red-300">
                        {titleBytes > MAX_TITLE_BYTES ? 'Shorten the title. Some characters use more than one byte.' : 'Enter a visible title without control characters.'}
                    </p>}
                </div>
                <div>
                    <label htmlFor="studio-price" className="mb-2 block font-medium">Ticket price</label>
                    <div className="relative">
                        <input id="studio-price" className={`${field} pr-20`} disabled={locked} required inputMode="decimal" value={price}
                            aria-invalid={!priceUsdc} aria-describedby="studio-price-hint" onChange={(event) => { setPrice(event.target.value); setError(''); }} />
                        <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-zinc-300">USDC</span>
                    </div>
                    <p id="studio-price-hint" className="mt-2 text-sm text-zinc-400">Minimum {MIN_PRICE} USDC per ticket, VAT included.</p>
                    {!priceUsdc && <p role="alert" className="mt-2 text-sm text-red-300">{ERRORS.invalid_ticket_price}</p>}
                </div>
            </div>
            <Card className="min-w-0 space-y-4 rounded-2xl p-4 sm:space-y-5 sm:p-7">
                <h2 className="hidden text-xl font-semibold tracking-tight sm:block">Upload summary</h2>
                <dl className="space-y-2 text-sm sm:space-y-4 text-zinc-300">
                    <div className="flex flex-wrap justify-between gap-2">
                        <dt>Ticket price</dt><dd className="font-medium text-white">{priceUsdc ? `${formatUsdc(priceUsdc)} USDC` : '—'}</dd>
                    </div>
                    <div className="flex flex-wrap justify-between gap-2">
                        <dt>Your balance</dt><dd className="font-medium text-white">{availableBalance !== undefined ? `${formatUsdc(availableBalance)} USDC` : balance.isError ? 'Unavailable' : 'Checking…'}</dd>
                    </div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-white/15 pt-3 text-base sm:pt-5 font-medium text-white">
                        <dt>Upload fee</dt><dd className="text-xl font-semibold">{fee ? `${formatUsdc(fee)} USDC` : '—'}</dd>
                    </div>
                </dl>
                {!resumable && !busy && balance.isError && <p role="alert" className="text-sm text-amber-200">
                    We couldn’t check your balance. <button className="min-h-11 underline" onClick={() => void balance.refetch()} disabled={balance.isFetching}>Try again</button>
                </p>}
                {!resumable && !busy && fee && availableBalance !== undefined && !enough && <p role="alert" className="text-sm text-amber-200">
                    Your balance is short by {formatUsdc(String(BigInt(fee) - BigInt(availableBalance)))} USDC.{' '}
                    {NEAR_NETWORK === 'testnet'
                        ? <>Send test USDC to your account <code className="break-all">{session.accountId}</code>.</>
                        : 'Please write to contact@youtick.net.'}
                    <button className="block min-h-11 underline" disabled={balance.isFetching} onClick={() => void balance.refetch()}>Refresh balance</button>
                </p>}
                {!busy && !resumable && source?.ok && !title && <p className="text-sm text-zinc-300">Enter a screening title to continue.</p>}
                {step === 'error' && error && <p className="text-sm text-red-300" role="alert">{error}</p>}
                {busy ? <div role="status" className="space-y-3">
                    <p className="flex items-center gap-2 font-medium"><Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                        {step === 'checking' && 'Checking your video…'}
                        {step === 'paying' && 'Waiting for your approval…'}
                        {step === 'resuming' && 'Checking your upload…'}
                        {step === 'uploading' && `Uploading video · ${progress}%`}
                        {step === 'processing' && 'Upload complete. Processing your video…'}
                        {step === 'discarding' && 'Discarding upload…'}
                    </p>
                    {step === 'uploading' && <progress className="w-full accent-indigo-300" value={progress} max={100} aria-label="Upload progress" />}
                </div> : resumable ? <>
                    <Button className={action} onClick={() => void resume()}>Resume this upload</Button>
                    <Button variant="outline" className={action} onClick={() => void discard()}>Discard this upload</Button>
                </> : <Button className={action} disabled={!ready} onClick={() => void start()}>
                    {fee ? `Pay ${formatUsdc(fee)} USDC and upload` : 'Pay and upload'}
                </Button>}
                <p className="text-sm leading-relaxed text-zinc-400">{resumable
                    ? 'The upload fee is paid. Resume continues the same upload without another fee.'
                    : 'The upload fee covers processing and is non-refundable. Keep this tab open until the upload finishes.'}</p>
            </Card>
        </div>
    </div>;
}
