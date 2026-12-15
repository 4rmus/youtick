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
import { field } from '@/components/ui/styles';
import { NEAR_CONFIG, NEAR_NETWORK } from '@/lib/constants';
import { formatUsdc } from '@/lib/livepeer-publication';
import {
    LIVEPEER_SOURCE_ACCEPT,
    LivepeerAdmissionDeniedError,
    advanceLivepeerUploadDraftStage,
    cancelLivepeerUpload,
    createLivepeerJobId,
    fingerprintLivepeerSource,
    heartbeatLivepeerUploadLease,
    livepeerSourceMaxBytes,
    livepeerUploadFeeUsdc,
    parseLivepeerPriceUsdc,
    preflightLivepeerUpload,
    readStoredUploadDraft,
    requestLivepeerUploadIntent,
    setUploadDraftFlag,
    STREAM_PROFILE_HASH,
    uploadLivepeerSource,
    validateLivepeerSourceFile,
    writeLivepeerUploadDraft,
    type LivepeerAdmissionReason,
    type LivepeerUploadIntent,
} from '@/lib/livepeer-upload';
import { studioEnabled } from '@/lib/v2/config';
import { readAccessKey } from '@/lib/v2/near-reads';
import {
    authorizeV2PaidJob, awaitV2Publication, bridgeStatusProbe, checkStudioUpload, clearStudioUpload, MIN_TICKET_PRICE_USDC, prepareV2UploadResume, processingWaitMs, PROFILE_ID,
    MAX_TITLE_BYTES, TERMINAL_UPLOAD_STATES, terminalUploadErrorCode, UploadError, validUploadTitle, v2ProfileOf, type ProcessingProbe,
} from '@/lib/v2/upload';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { useScreeningDetails } from '@/lib/v2/screening-editor';
import { screeningInfo } from '@/lib/v2/screening-guide';
import { ScreeningEditor, useStudioWork } from './ScreeningEditor';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { SignedInBar, SignInPanel } from './SignInPanel';

const FORMATS = LIVEPEER_SOURCE_ACCEPT.replaceAll('.', '').toUpperCase().replace('WEBM', 'WebM').split(',').join(', ');
const MIN_PRICE = formatUsdc(String(MIN_TICKET_PRICE_USDC));

export function studioPrice(price: string): string | null {
    try {
        const amount = parseLivepeerPriceUsdc(price);
        return BigInt(amount) >= MIN_TICKET_PRICE_USDC ? amount : null;
    } catch {
        return null;
    }
}

function fileSize(bytes: number, tr: boolean): string {
    if (bytes < 1000) return `${bytes} B`;
    const scale = bytes >= 1e9 ? 1e9 : bytes >= 1e6 ? 1e6 : 1e3;
    return `${Number((bytes / scale).toFixed(2)).toLocaleString(tr ? 'tr-TR' : 'en-GB', { useGrouping: false })} ${scale === 1e9 ? 'GB' : scale === 1e6 ? 'MB' : 'KB'}`;
}

const ERRORS = {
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
    draft_check_failed: 'We couldn’t check your previous upload. Select the video again to retry.',
    upload_not_confirmed: 'We couldn’t confirm the upload. Check its status before trying again.',
    livepeer_draft_write_failed: 'Your browser could not save this upload. Check that site storage is available.',
    livepeer_pending_upload_exists: 'Another upload is waiting. Select its original file to check the status.',
    livepeer_paid_job_conflict: 'The saved upload does not match the account or screening. Contact support before continuing.',
    livepeer_job_missing: 'The upload is not visible yet. Check again in a minute.',
    livepeer_processing_timeout: 'The fee is paid and the video is still being processed. Keep this tab open and check again later.',
    livepeer_upload_expired: 'This upload expired before the video was processed. The fee is not refunded; start a new upload.',
    livepeer_provider_failed: 'The video could not be processed. The fee is not refunded; start a new upload with another file.',
    provider_recovery_not_ready: 'This upload is not ready to resume. Please check again later.',
    livepeer_resume_required: 'Check the original upload before continuing.',
    upload_cancel_denied: 'This upload can no longer be discarded: the video was already received, or the job has ended. Use Resume to see where it stands.',
    livepeer_already_published: 'This screening is already published.',
    livepeer_resume_file_mismatch: 'Choose the same file you started this upload with.',
    account_not_ready: 'Your youtick account is still being set up. Please try again in a minute.',
    popup_blocked: 'Your browser blocked the approval window. Allow pop-ups for this site and try again.',
};

const ERRORS_TR: Record<keyof typeof ERRORS, string> = {
    empty_file: 'Bu dosya boş. Başka bir video seç.',
    unsupported_video_type: 'Bu video biçimi desteklenmiyor. Dosya türünü ve uzantısını kontrol et.',
    source_limit_exceeded: 'Dosya boyutu yükleme sınırını aşıyor.',
    invalid_title: `En fazla ${MAX_TITLE_BYTES} bayt uzunluğunda, kontrol karakteri içermeyen bir başlık gir.`,
    invalid_ticket_price: `En az ${MIN_PRICE} USDC gir. Virgülden sonra en fazla altı basamak kullanabilirsin. Örneğin 7,50.`,
    insufficient_balance: 'Bakiyen yükleme ücretini karşılamıyor.',
    near_auth_login_cancelled: 'Ödeme iptal edildi.',
    near_auth_access_denied: 'Ödeme onaylanmadı.',
    approval_rejected: 'Ödeme onaylanmadı. Tekrar dene.',
    approval_expired: 'Onay süresi doldu. Tekrar dene.',
    delegate_stale: 'Onay süresi doldu. Tekrar dene.',
    identity_limit_reached: 'Günlük yükleme sınırına ulaştın.',
    daily_limit_reached: 'Bugün için yüklemeler durduruldu. Yarın tekrar dene.',
    rate_limited: 'Çok fazla deneme yapıldı. Bir dakika sonra tekrar dene.',
    uploads_paused: 'Yüklemeler duraklatıldı. Daha sonra tekrar dene.',
    admission_closed: 'Hesabın henüz yüklemeye açık değil. youtick.net/tr/apply üzerinden başvurabilir veya contact@youtick.net adresine yazabilirsin.',
    admission_denied: 'Şu anda yoğunluk var. Birkaç dakika sonra tekrar dene.',
    provider_admission_closed: 'Yükleme kapasitesi dolu. Daha sonra tekrar dene. Ücret alınmadı.',
    media_provider_not_ready: 'Şu anda video yüklenemiyor. Ücret alınmadı. Daha sonra tekrar dene.',
    profile_not_allowed: 'Bu sürümle yükleme başlatılamıyor. Sayfayı yenile veya uygulamayı güncelle. Ücret alınmadı.',
    job_conflict: 'Bu yükleme zaten kayıtlı. Sayfayı yenileyip baştan başla.',
    draft_check_failed: 'Önceki yüklemen kontrol edilemedi. Videoyu tekrar seç.',
    upload_not_confirmed: 'Yükleme henüz doğrulanamadı. Tekrar denemeden önce durumunu kontrol et.',
    livepeer_draft_write_failed: 'Tarayıcın yükleme bilgilerini kaydedemedi. Site verilerinin kaydedilmesine izin verildiğini kontrol et.',
    livepeer_pending_upload_exists: 'Bekleyen bir yüklemen var. Durumunu kontrol etmek için ilk seçtiğin dosyayı seç.',
    livepeer_paid_job_conflict: 'Kayıtlı yükleme, hesapla veya eserle eşleşmiyor. Devam etmeden önce destek al.',
    livepeer_job_missing: 'Yükleme henüz görünmüyor. Bir dakika sonra tekrar kontrol et.',
    livepeer_processing_timeout: 'Ücret ödendi. Video hâlâ işleniyor. Bu sekmeyi açık tut ve daha sonra tekrar kontrol et.',
    livepeer_upload_expired: 'Video işlenmeden yükleme süresi doldu. Ücret iade edilmez. Yeni bir yükleme başlat.',
    livepeer_provider_failed: 'Video işlenemedi. Ücret iade edilmez. Başka bir dosyayla yeni bir yükleme başlat.',
    provider_recovery_not_ready: 'Yüklemeye henüz devam edilemiyor. Daha sonra tekrar kontrol et.',
    livepeer_resume_required: 'Devam etmeden önce ilk yüklemeyi kontrol et.',
    upload_cancel_denied: 'Video alındığı veya işlem sona erdiği için yükleme silinemiyor. Durumu görmek için yüklemeye devam et.',
    livepeer_already_published: 'Bu eser zaten yayımlandı.',
    livepeer_resume_file_mismatch: 'Yüklemeyi başlatırken kullandığın dosyayı seç.',
    account_not_ready: 'Hesabın hazırlanıyor. Bir dakika sonra tekrar dene.',
    popup_blocked: 'Tarayıcın onay penceresini engelledi. Açılır pencerelere izin verip tekrar dene.',
};

/** Preflight refusals with a Bridge reason; any other reason keeps the `admission_denied` copy. */
const ADMISSION_ERRORS: Partial<Record<LivepeerAdmissionReason, string>> = {
    source_too_large: ERRORS.source_limit_exceeded,
    reservation_budget: 'Another upload is in progress on the platform. Please try again in a few minutes. No fee was taken.',
    active_upload: 'You already have an upload in progress. Finish it, or wait about 30 minutes after leaving it, before starting another. No fee was taken.',
    daily_limit: 'You have used today\'s upload attempts. Please try again after midnight UTC. No fee was taken.',
    capacity: 'Uploads are at capacity right now. Please try again in a few minutes. No fee was taken.',
};

const ADMISSION_ERRORS_TR: Partial<Record<LivepeerAdmissionReason, string>> = {
    source_too_large: ERRORS_TR.source_limit_exceeded,
    reservation_budget: 'Platformda başka bir yükleme devam ediyor. Birkaç dakika sonra tekrar dene. Ücret alınmadı.',
    active_upload: 'Devam eden bir yüklemen var. Önce onu tamamla veya kapattıktan sonra yaklaşık 30 dakika bekle. Ücret alınmadı.',
    daily_limit: 'Günlük yükleme hakkını kullandın. UTC ile gece yarısından sonra tekrar dene. Ücret alınmadı.',
    capacity: 'Yükleme kapasitesi dolu. Birkaç dakika sonra tekrar dene. Ücret alınmadı.',
};

/** Codes whose copy differs once the fee is paid (the upload intent and later). */
const PAID_CAPACITY = 'Uploads are at capacity right now. Your fee is paid and this upload stays here; use Resume later.';

// Only definite refusals let the creator retry after a fee request left the browser.
const FEE_REFUSALS = new Set([
    'insufficient_balance', 'delegate_stale', 'approval_mismatch', 'approval_rejected', 'approval_expired',
    'identity_limit_reached', 'daily_limit_reached', 'rate_limited', 'uploads_paused', 'quote_required',
    'upload_invalid', 'upload_key_expired', 'profile_not_allowed', 'uploads_misconfigured', 'fee_mismatch',
]);

type Step = 'idle' | 'checking' | 'paying' | 'confirming' | 'resuming' | 'uploading' | 'processing' | 'discarding' | 'published' | 'error';

export function uploadErrorMessage(error: unknown, feePaid = false, tr = false): string {
    const refusals = tr ? ADMISSION_ERRORS_TR : ADMISSION_ERRORS;
    if (error instanceof LivepeerAdmissionDeniedError && error.reason && refusals[error.reason]) {
        return refusals[error.reason]!;
    }
    const code = error instanceof Error ? error.message : '';
    if (feePaid && ['near_auth_login_cancelled', 'near_auth_access_denied', 'approval_rejected'].includes(code)) {
        return tr ? 'Yüklemeye devam etme onayı alınamadı. Önceki ödemen geçerli.'
            : 'Resuming the upload was not approved. Your earlier payment still applies.';
    }
    if (feePaid && code === 'provider_admission_closed') {
        return tr ? 'Ücret ödendi. Şu anda kapasite dolu. Daha sonra aynı yüklemeye devam edebilirsin.' : PAID_CAPACITY;
    }
    if (Object.hasOwn(ERRORS, code)) return (tr ? ERRORS_TR : ERRORS)[code as keyof typeof ERRORS];
    if (feePaid) return tr ? 'Yükleme kesildi. Tekrar ödeme yapmadan aynı yüklemeye devam et.' : 'The upload was interrupted. Use Resume to check the same upload.';
    return tr ? 'Yükleme tamamlanamadı. Bağlantını kontrol edip tekrar dene.' : 'We couldn’t complete the upload. Check your connection and try again.';
}

export function UploadForm() {
    const { config, session } = useNearAuthV2();
    const { turkish: tr } = useBrowserLanguages();
    if (!studioEnabled(config.marketContractId)) {
        return <ScreenState icon={<Clapperboard className="h-7 w-7" />} title={tr ? 'Yüklemeler kapalı' : 'Uploads are not open here'}
            description={tr ? 'Bu ortamda video yükleme özelliği kullanılamıyor.' : 'This environment is not configured for V2 uploads.'} />;
    }
    if (session.status !== 'signed_in') {
        return <Card lang={tr ? 'tr' : 'en'} className="mx-auto grid max-w-4xl overflow-hidden rounded-2xl md:grid-cols-2">
            <Image src={artistPhoto} alt="" className="aspect-video w-full object-cover object-left md:h-full" />
            <div className="min-w-0 space-y-5 self-center p-5 sm:p-9 md:py-14">
                <p className="flex items-center gap-2 text-sm font-medium text-indigo-200"><Clapperboard aria-hidden="true" className="size-5" />{tr ? 'Sanatçı stüdyosu' : 'Creator studio'}</p>
                <h1 className="text-3xl font-semibold tracking-tight">{tr ? 'Eser yükle' : 'Upload a screening'}</h1>
                <p className="leading-relaxed text-zinc-300">{tr
                    ? 'Videonu seç ve bilet fiyatını belirle. Yükleme ücretini onaylamadan önce göreceksin.'
                    : 'Choose a video and set your ticket price. You’ll see the upload fee before you approve it.'}</p>
                <div className="[&_button]:min-h-12 [&_button]:w-full [&_button]:whitespace-normal [&_button]:rounded-full"><SignInPanel turkish={tr} /></div>
                <p className="text-sm text-zinc-400">{tr ? 'Yükleme iznin yok mu?' : 'Need creator access?'}{' '}
                    <Link href={tr ? '/tr/apply' : '/apply'} className="text-white underline underline-offset-4">{tr ? 'Sanatçı olarak başvur' : 'Apply as an artist'}</Link></p>
            </div>
        </Card>;
    }
    return <ScreeningUpload key={session.accountId} session={session} />;
}

export function PublishedUpload({ id, title, tr, edit }: { id: string; title: string; tr: boolean; edit: () => void }) {
    const { config } = useNearAuthV2();
    useEffect(() => { window.scrollTo({ top: 0, behavior: 'instant' }); }, []);
    const { data: item } = useStudioWork(id);
    const details = useScreeningDetails(config, item);
    const artist = details.data?.name || (item && screeningInfo(item, config.marketContractId)?.artist.name);
    const missing = details.data === null && !artist;
    const editor = <Button variant={artist ? 'outline' : 'default'} onClick={edit}>
        <Clapperboard aria-hidden="true" />{missing ? (tr ? 'Tanıtımı tamamla' : 'Complete screening details')
            : (tr ? 'Eser tanıtımını düzenle' : 'Edit screening details')}
    </Button>;
    const page = <Button asChild variant={artist ? 'default' : 'outline'}>
        <Link href={`/tickets/buy?publication=${encodeURIComponent(id)}`}>{tr ? 'Gösterim sayfasını aç' : 'Open the ticket page'} <ArrowUpRight /></Link>
    </Button>;
    return <ScreenState tone="success" icon={<CheckCircle2 className="size-7" />} title={tr ? 'Eserin yayımlandı' : 'Your screening is published'}>
        <p className="text-xl font-semibold [overflow-wrap:anywhere]">{title}</p>
        {missing && <p className="mt-3 leading-relaxed text-zinc-300">{tr
            ? 'Gösterim sayfanda henüz sanatçı adı yok. Tanıtım için adını eklemen yeterli.'
            : 'Your screening is live without an artist name. Add yours so viewers know who made it.'}</p>}
        <div className="mx-auto mt-6 grid max-w-xs gap-3">{artist ? <>{page}{editor}</> : <>{editor}{page}</>}</div>
    </ScreenState>;
}

function ScreeningUpload({ session }: { session: { accountId: string; publicKey: string } }) {
    const { config, view } = useNearAuthV2();
    const { turkish: tr } = useBrowserLanguages();
    const [editing, setEditing] = useState(false);
    const [file, setFile] = useState<File | null>(null);
    const [title, setTitle] = useState('');
    const [price, setPrice] = useState(MIN_PRICE);
    const [step, setStep] = useState<Step>('idle');
    const [progress, setProgress] = useState(0);
    const [error, setError] = useState('');
    const [jobId, setJobId] = useState<string | null>(null);
    const [recovery, setRecovery] = useState<'new' | 'pending' | 'paid' | 'processing'>('new');
    const resumable = recovery === 'paid' || recovery === 'processing';
    const pending = recovery === 'pending';
    const discardDialog = useRef<HTMLDialogElement>(null);
    const [savedName, setSavedName] = useState(() => readStoredUploadDraft(session.accountId)?.sourceName);
    const operation = useRef<AbortController | null>(null);
    useEffect(() => () => operation.current?.abort(), []);

    const balance = useQuery({
        queryKey: ['v2UsdcBalance', session.accountId],
        queryFn: () => view<string>(NEAR_CONFIG.usdcContractId, 'ft_balance_of', { account_id: session.accountId }),
    });
    const source = file && validateLivepeerSourceFile(file);
    const fee = file && source?.ok ? livepeerUploadFeeUsdc(file.size) : null;
    const availableBalance = balance.isError ? undefined : balance.data;
    const enough = fee !== null && availableBalance !== undefined && BigInt(availableBalance) >= BigInt(fee);
    const usdc = (micro: string) => tr ? formatUsdc(micro).replace('.', ',') : formatUsdc(micro);
    const priceUsdc = studioPrice(price);
    const titleBytes = new TextEncoder().encode(title.trim()).length;
    const titleValid = validUploadTitle(title);
    const ready = recovery === 'new' && enough && titleValid && priceUsdc !== null;

    function fail(reason: unknown, feePaid = false) {
        setStep('error');
        setError(uploadErrorMessage(reason, feePaid, tr));
    }

    async function selectFile(selected: File | null) {
        if (operation.current) return;
        setFile(selected);
        setError('');
        setStep('idle');
        if (!selected || !validateLivepeerSourceFile(selected).ok) return;

        const controller = new AbortController();
        operation.current = controller;
        setStep('checking');
        try {
            const saved = await checkStudioUpload(view, config.marketContractId, session.accountId, selected);
            if (controller.signal.aborted) return;
            if (saved) {
                setJobId(saved.jobId);
                setTitle(saved.title);
                setPrice(saved.price);
                if (saved.state === 'published') {
                    clearStudioUpload(session.accountId, saved.jobId);
                    setStep('published');
                    return;
                }
                setRecovery(saved.state === 'pending' ? 'pending' : saved.processing ? 'processing' : 'paid');
            } else if (pending) {
                throw new UploadError('upload_not_confirmed');
            } else {
                setJobId(null);
                setSavedName(undefined);
            }
            setStep('idle');
        } catch (reason) {
            if (controller.signal.aborted) return;
            if (!pending) setFile(null);
            fail(reason instanceof UploadError ? reason : new UploadError(pending ? 'upload_not_confirmed' : 'draft_check_failed'));
        } finally {
            if (operation.current === controller) operation.current = null;
        }
    }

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
        setRecovery('processing');
        try {
            await awaitV2Publication({ accountId, jobId: activeJobId, waitMs, probe, signal: controller.signal });
        } catch (reason) {
            if (reason instanceof UploadError && reason.message !== 'livepeer_processing_timeout') {
                clearStudioUpload(accountId, activeJobId);
                setSavedName(undefined);
                setRecovery('new');
                setJobId(null);
            }
            // On the timeout the fee stays paid and the job stays resumable; only this page stops waiting.
            throw reason;
        }
        clearStudioUpload(accountId, activeJobId);
        setRecovery('new');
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
        if (!file || !source?.ok || !ready || !priceUsdc || operation.current) return;
        // Opened in the click handler so the browser does not block the approval window.
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) return fail(new UploadError('popup_blocked'));
        const controller = new AbortController();
        operation.current = controller;
        setError('');
        setProgress(0);
        const accountId = session.accountId;
        let submittedJob: string | null = null;
        let feePaid = false;
        try {
            setStep('checking');
            const activeJobId = jobId ?? createLivepeerJobId();
            const fingerprint = await fingerprintLivepeerSource(file);
            controller.signal.throwIfAborted();
            const previous = readStoredUploadDraft(accountId);
            if (previous && previous.jobId !== activeJobId && (previous.paymentAttempted || previous.stage !== 'payment_pending')) {
                setSavedName(previous.sourceName);
                setFile(null);
                throw new UploadError('livepeer_pending_upload_exists');
            }
            setJobId(activeJobId);
            writeLivepeerUploadDraft(accountId, {
                schema: 'youtick.livepeer-ui-draft.v2', stage: 'payment_pending', jobId: activeJobId, title: title.trim(), price,
                sourceBytes: file.size, sourceName: file.name, sourceLastModified: file.lastModified,
                sourceFingerprintSha256: fingerprint,
            });
            await preflightLivepeerUpload({ accountId, jobId: activeJobId, generation: 1, expectedSourceBytes: file.size });
            setStep('paying');
            const paid = await authorizeV2PaidJob({
                config, usdcContractId: NEAR_CONFIG.usdcContractId, session: { accountId, publicKey: session.publicKey },
                jobId: activeJobId, title, priceUsdc, expectedSourceBytes: file.size, popup, redirectUri: window.location.origin,
                deps: {
                    view, accessKey: readAccessKey,
                    beforeFeeRelay: () => {
                        controller.signal.throwIfAborted();
                        setUploadDraftFlag(accountId, activeJobId, 'paymentAttempted', true);
                        submittedJob = activeJobId;
                        setStep('confirming');
                    },
                },
                signal: controller.signal,
            });
            feePaid = true;
            setRecovery('paid');
            advanceLivepeerUploadDraftStage(accountId, activeJobId, 'authorized');
            void balance.refetch();
            const intent = await requestLivepeerUploadIntent({
                accountId, jobId: activeJobId, generation: 1, expectedSourceBytes: file.size,
                sourceFingerprintSha256: fingerprint, sourceType: source.sourceType, signal: controller.signal,
                // The hash the chain job carries (a reused job keeps its own).
                profileId: PROFILE_ID, profileConfigSha256: paid.profileConfigSha256,
            });
            await transfer(accountId, activeJobId, intent, controller, processingWaitMs(v2ProfileOf(paid.profileConfigSha256)),
                await probeFor(accountId, activeJobId, paid.profileConfigSha256));
        } catch (reason) {
            if (!popup.closed) popup.close();
            if (controller.signal.aborted) return;
            const code = reason instanceof Error ? reason.message : '';
            if (!feePaid && submittedJob && FEE_REFUSALS.has(code)) {
                try {
                    clearStudioUpload(accountId, submittedJob);
                    setJobId(null);
                } catch {
                    setRecovery('pending');
                    return fail(new UploadError('upload_not_confirmed'));
                }
            } else if (!feePaid && (submittedJob || code === 'livepeer_resume_required')) {
                setRecovery('pending');
                return fail(new UploadError('upload_not_confirmed'));
            }
            fail(reason, feePaid);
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
        if (!jobId || recovery !== 'paid' || operation.current) return;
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
        clearStudioUpload(accountId, activeJobId);
        setRecovery('new');
        setJobId(null);
        setSavedName(undefined);
        setProgress(0);
        setStep('idle');
    }

    async function resume() {
        if (!file || !jobId || !resumable || operation.current) return;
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
            const probe = await probeFor(session.accountId, jobId, STREAM_PROFILE_HASH);
            if ('state' in result) {
                if (TERMINAL_UPLOAD_STATES.includes(result.state)) {
                    // Nothing more can happen on this job; the next attempt is a new job.
                    clearStudioUpload(session.accountId, jobId);
                    setSavedName(undefined);
                    setRecovery('new');
                    setJobId(null);
                    throw new UploadError(terminalUploadErrorCode(result.state));
                }
                await awaitPublication(session.accountId, jobId, controller, waitMs, probe);
            } else {
                await transfer(session.accountId, jobId, result, controller, waitMs, probe);
            }
        } catch (reason) {
            if (!popup.closed) popup.close();
            // A resumed upload was paid for.
            if (controller.signal.aborted) return;
            if (reason instanceof UploadError && reason.message === 'livepeer_already_published') {
                setRecovery('pending');
            }
            fail(reason, true);
        } finally {
            if (operation.current === controller) operation.current = null;
        }
    }

    if (editing) return <ScreeningEditor creator={session.accountId} tr={tr} initialId={step === 'published' ? jobId : null} back={() => setEditing(false)} />;
    if (step === 'published' && jobId) {
        return <PublishedUpload id={jobId} title={title.trim()} tr={tr} edit={() => setEditing(true)} />;
    }

    const busy = step !== 'idle' && step !== 'error';
    const locked = busy || recovery !== 'new';
    const action = 'min-h-12 w-full gap-2 whitespace-normal rounded-full px-5 text-base font-semibold';
    return <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-4 sm:space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
            <p className="hidden items-center gap-2 text-sm font-medium text-indigo-200 sm:inline-flex"><Clapperboard aria-hidden="true" className="size-5" />{tr ? 'Sanatçı stüdyosu' : 'Creator studio'}</p>
            <div className="min-w-0 max-sm:w-full max-sm:[&_span]:text-xs [&_button]:min-h-11 [&_code]:break-all"><SignedInBar busy={busy} tr={tr} /></div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Eser yükle' : 'Upload a screening'}</h1>
            {!locked && <Button variant="outline" onClick={() => setEditing(true)}>
                <Clapperboard aria-hidden="true" />{tr ? 'Sanatçı paneli' : 'Artist dashboard'}
            </Button>}
        </div>
        <div className="grid items-start gap-4 sm:gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] lg:gap-8">
            <div className="min-w-0 space-y-4 sm:space-y-5">
                <div>
                    <label className="relative flex min-h-28 flex-col items-center justify-center gap-1.5 rounded-2xl border border-dashed border-indigo-300/60 bg-indigo-400/[0.06] p-4 text-center focus-within:ring-2 focus-within:ring-indigo-300 hover:border-indigo-200 sm:min-h-48 sm:gap-2 sm:p-5">
                        <input type="file" aria-label={tr ? 'Video dosyası' : 'Video file'} aria-describedby="studio-formats" accept={LIVEPEER_SOURCE_ACCEPT} disabled={locked}
                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
                            onChange={(event) => {
                                void selectFile(event.target.files?.[0] ?? null);
                                event.target.value = '';
                            }} />
                        {file ? <FileVideo className="size-7 text-indigo-300" aria-hidden="true" /> : <CloudUpload className="size-8 text-indigo-300" aria-hidden="true" />}
                        <span className="max-w-full text-lg font-semibold [overflow-wrap:anywhere]">{file ? file.name : tr ? 'Video seç' : 'Choose a video'}</span>
                        {file && <span className="text-sm text-zinc-300">{fileSize(file.size, tr)}{!locked && <span className="ml-3 underline underline-offset-4">{tr ? 'Dosyayı değiştir' : 'Change file'}</span>}</span>}
                        <span id="studio-formats" className={source?.ok ? 'sr-only sm:not-sr-only sm:text-sm sm:text-zinc-400' : 'text-sm text-zinc-400'}>{FORMATS} · {tr ? 'En fazla' : 'Up to'} {fileSize(livepeerSourceMaxBytes(), tr)}</span>
                    </label>
                    {savedName && !file && <p className="mt-2 text-sm text-indigo-200 [overflow-wrap:anywhere]">{tr ? `Önceki yüklemeyi kontrol etmek için ${savedName} dosyasını seç.` : `To check your previous upload, choose ${savedName}.`}</p>}
                    {source && !source.ok && <p role="alert" className="mt-2 text-sm text-red-300">{(tr ? ERRORS_TR : ERRORS)[source.error]}</p>}
                </div>
                <div>
                    <div className="mb-2 flex items-baseline justify-between gap-3">
                        <label htmlFor="studio-title" className="font-medium">{tr ? 'Eser adı' : 'Screening title'}</label>
                        <span className="text-sm tabular-nums text-zinc-400">{titleBytes} / {MAX_TITLE_BYTES} {tr ? 'bayt' : 'bytes'}</span>
                    </div>
                    <input id="studio-title" className={field} value={title} disabled={locked} required placeholder={tr ? 'Bilette görünecek ad' : 'As it will appear on the ticket'}
                        aria-invalid={!!title && !titleValid} onChange={(event) => { setTitle(event.target.value); setError(''); }} />
                    {title && !titleValid && <p role="alert" className="mt-2 text-sm text-red-300">
                        {titleBytes > MAX_TITLE_BYTES
                            ? (tr ? 'Eser adını kısalt. Bazı harfler birden fazla bayt kullanır.' : 'Shorten the title. Some characters use more than one byte.')
                            : (tr ? 'Görünür karakterlerden oluşan bir eser adı gir.' : 'Enter a visible title without control characters.')}
                    </p>}
                </div>
                <div>
                    <label htmlFor="studio-price" className="mb-2 block font-medium">{tr ? 'Bilet fiyatı' : 'Ticket price'}</label>
                    <div className="relative">
                        <input id="studio-price" className={`${field} pr-20`} disabled={locked} required inputMode="decimal" value={tr ? price.replace('.', ',') : price}
                            aria-invalid={!priceUsdc} aria-describedby="studio-price-hint" onChange={(event) => { setPrice(tr ? event.target.value.replace(',', '.') : event.target.value); setError(''); }} />
                        <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-zinc-300">USDC</span>
                    </div>
                    <p id="studio-price-hint" className="mt-2 text-sm text-zinc-400">{tr ? `Bilet başına KDV dahil en az ${MIN_PRICE} USDC.` : `Minimum ${MIN_PRICE} USDC per ticket, VAT included.`}</p>
                    {!priceUsdc && <p role="alert" className="mt-2 text-sm text-red-300">{(tr ? ERRORS_TR : ERRORS).invalid_ticket_price}</p>}
                </div>
            </div>
            <Card className="min-w-0 space-y-4 rounded-2xl p-4 sm:space-y-5 sm:p-7">
                <h2 className="hidden text-xl font-semibold tracking-tight sm:block">{tr ? 'Yükleme özeti' : 'Upload summary'}</h2>
                <dl className="space-y-2 text-sm text-zinc-300 sm:space-y-4">
                    <div className="flex flex-wrap justify-between gap-2">
                        <dt>{tr ? 'Bilet fiyatı' : 'Ticket price'}</dt><dd className="font-medium text-white">{priceUsdc ? `${usdc(priceUsdc)} USDC` : '—'}</dd>
                    </div>
                    <div className="flex flex-wrap justify-between gap-2">
                        <dt>{tr ? 'Bakiyen' : 'Your balance'}</dt><dd className="font-medium text-white">{availableBalance !== undefined ? `${usdc(availableBalance)} USDC` : balance.isError ? (tr ? 'Alınamadı' : 'Unavailable') : (tr ? 'Kontrol ediliyor…' : 'Checking…')}</dd>
                    </div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-white/15 pt-3 text-base font-medium text-white sm:pt-5">
                        <dt>{tr ? 'Yükleme ücreti' : 'Upload fee'}</dt><dd className="text-xl font-semibold">{fee ? `${usdc(fee)} USDC` : '—'}</dd>
                    </div>
                </dl>
                {!locked && balance.isError && <p role="alert" className="text-sm text-amber-200">
                    {tr ? 'Bakiye kontrol edilemedi.' : 'We couldn’t check your balance.'}{' '}<button className="min-h-11 underline" onClick={() => void balance.refetch()} disabled={balance.isFetching}>{tr ? 'Tekrar dene' : 'Try again'}</button>
                </p>}
                {!locked && fee && availableBalance !== undefined && !enough && <p role="alert" className="text-sm text-amber-200">
                    {tr ? 'Eksik bakiye' : 'Your balance is short by'} {usdc(String(BigInt(fee) - BigInt(availableBalance)))} USDC.{' '}
                    {NEAR_NETWORK === 'testnet'
                        ? <>{tr ? 'Test USDC gönderebileceğin hesap' : 'Send test USDC to your account'} <code className="break-all">{session.accountId}</code>.</>
                        : tr ? 'contact@youtick.net adresine yazabilirsin.' : 'Please write to contact@youtick.net.'}
                    <button className="block min-h-11 underline" disabled={balance.isFetching} onClick={() => void balance.refetch()}>{tr ? 'Bakiyeyi yenile' : 'Refresh balance'}</button>
                </p>}
                {!locked && source?.ok && !title && <p className="text-sm text-zinc-300">{tr ? 'Devam etmek için eser adını gir.' : 'Enter a screening title to continue.'}</p>}
                {step === 'error' && error && <p className="text-sm text-red-300" role="alert">{error}</p>}
                {!pending && <p className="text-sm leading-relaxed text-zinc-400">{resumable
                    ? (tr ? 'Ücret ödendi. Bu sekmeyi açık tut. Tekrar ödemeden devam edebilirsin.' : 'Fee paid. Keep this tab open. You can resume without paying again.')
                    : (tr ? 'Yükleme ücreti iade edilmez. Yükleme bitene kadar bu sekmeyi açık tut.' : 'The processing fee is non-refundable. Keep this tab open until the upload finishes.')}</p>}
                {busy ? <div role="status" className="space-y-3">
                    <p className="flex items-center gap-2 font-medium"><Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                        {step === 'checking' && (tr ? 'Video kontrol ediliyor…' : 'Checking your video…')}
                        {step === 'paying' && (tr ? 'Onayın bekleniyor…' : 'Waiting for your approval…')}
                        {step === 'confirming' && (tr ? 'Yükleme ücreti doğrulanıyor…' : 'Confirming the upload fee…')}
                        {step === 'resuming' && (tr ? 'Yükleme kontrol ediliyor…' : 'Checking your upload…')}
                        {step === 'uploading' && (tr ? `Video yükleniyor · %${progress}` : `Uploading video · ${progress}%`)}
                        {step === 'processing' && (tr ? 'Yükleme tamamlandı. Video işleniyor…' : 'Upload complete. Processing your video…')}
                        {step === 'discarding' && (tr ? 'Yükleme siliniyor…' : 'Discarding upload…')}
                    </p>
                    {step === 'uploading' && <progress className="block h-2 w-full appearance-none overflow-hidden rounded-full bg-zinc-700 [&::-moz-progress-bar]:bg-indigo-300 [&::-webkit-progress-bar]:bg-zinc-700 [&::-webkit-progress-value]:bg-indigo-300" value={progress} max={100} aria-label={tr ? 'Yükleme ilerlemesi' : 'Upload progress'} />}
                </div> : pending ? <>
                    {!error && <p role="status" className="text-sm text-amber-200">{tr ? 'Yükleme henüz doğrulanamadı. Bir dakika sonra tekrar kontrol et.' : 'The upload is still unconfirmed. Check again in a minute.'}</p>}
                    <Button className={action} onClick={() => void selectFile(file)}>{tr ? 'Yükleme durumunu kontrol et' : 'Check upload status'}</Button>
                    <p className="text-sm text-zinc-300">{tr ? 'Tekrar ödeme yapma. Durum değişmezse' : 'Don’t pay again. If the status doesn’t change,'}{' '}<a href="mailto:contact@youtick.net" className="underline">{tr ? 'destek al' : 'contact support'}</a>.</p>
                </> : resumable ? <>
                    <Button className={action} onClick={() => void resume()}>{recovery === 'processing' ? (tr ? 'İşlem durumunu kontrol et' : 'Check processing status') : (tr ? 'Yüklemeye devam et' : 'Resume this upload')}</Button>
                    {recovery === 'paid' && <Button variant="ghost" className="min-h-11 w-full text-zinc-300" onClick={() => discardDialog.current?.showModal()}>{tr ? 'Yüklemeyi sil' : 'Discard this upload'}</Button>}
                </> : <Button className={action} disabled={!ready} onClick={() => void start()}>
                    {fee ? (tr ? `${usdc(fee)} USDC öde ve yükle` : `Pay ${usdc(fee)} USDC and upload`) : (tr ? 'Öde ve yükle' : 'Pay and upload')}
                </Button>}
                <dialog ref={discardDialog} aria-labelledby="discard-title" className="m-auto w-[calc(100%-2rem)] max-w-md space-y-4 rounded-2xl border border-white/15 bg-zinc-950 p-6 text-white backdrop:bg-black/75">
                    <h2 id="discard-title" className="text-xl font-semibold">{tr ? 'Yükleme silinsin mi?' : 'Discard this upload?'}</h2>
                    <p className="text-zinc-300">{tr ? 'Bu yüklemeye daha sonra devam edemezsin. Ücret iade edilmez.' : 'You won’t be able to resume this upload. The fee will not be refunded.'}</p>
                    <div className="flex flex-wrap justify-end gap-3">
                        <Button variant="outline" className="min-h-11" onClick={() => discardDialog.current?.close()}>{tr ? 'Yüklemeyi koru' : 'Keep upload'}</Button>
                        <Button className="min-h-11 bg-red-300 text-black hover:bg-red-200" onClick={() => { discardDialog.current?.close(); void discard(); }}>{tr ? 'Kalıcı olarak sil' : 'Discard permanently'}</Button>
                    </div>
                </dialog>
            </Card>
        </div>
    </div>;
}
