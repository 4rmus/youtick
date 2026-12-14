'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, Check, Clapperboard, ImagePlus, Link2, X } from 'lucide-react';
import { publicPage } from '@/components/PageShell';
import { Button } from '@/components/ui/button';
import { useAllVideos } from '@/hooks/useAllVideos';
import { readLivepeerPublication, type LivepeerPublication } from '@/lib/livepeer-publication';
import { screeningInfo } from '@/lib/v2/screening-guide';
import {
    copyLimits, maxCoverBytes, parseTrailer, publishDetails, useScreeningDetails, validCopy, type CoverEdit, type PublishedScreening,
} from '@/lib/v2/screening-editor';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { TrailerPlayer } from './ScreeningActions';
import { PublishedCover, ScreeningCover } from './ScreeningCover';

type Props = { creator: string; tr: boolean; initialId: string | null; back: () => void };

export function ScreeningEditor({ creator, tr, initialId, back }: Props) {
    const [id, setId] = useState(initialId);
    const [busy, setBusy] = useState(false);
    const [dirty, setDirty] = useState(false);
    function leave() {
        if (dirty && !confirm(tr ? 'Yayımlanmamış değişikliklerden vazgeçilsin mi?' : 'Discard unpublished changes?')) return;
        setDirty(false);
        if (id && !initialId) setId(null);
        else back();
    }
    return <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-4">
        <button disabled={busy} className="inline-flex min-h-11 items-center gap-2 text-sm text-zinc-300 hover:text-white" onClick={leave}>
            <ArrowLeft className="size-4" />{id && !initialId ? (tr ? 'Eserlerim' : 'My screenings') : (tr ? 'Stüdyo' : 'Studio')}
        </button>
        {id ? <SelectedScreening {...{ id, creator, tr, setBusy, setDirty, busy, dirty }} />
            : <MyScreenings creator={creator} tr={tr} select={setId} />}
    </div>;
}

function MyScreenings({ creator, tr, select }: { creator: string; tr: boolean; select: (id: string) => void }) {
    const list = useAllVideos();
    const own = list.publications.filter(work => work.creator_id === creator && work.availability === 'ACTIVE');
    return <>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Eserlerim' : 'My screenings'}</h1>
        <p className="text-zinc-300">{tr ? 'Tanıtımını düzenlemek istediğin eseri seç.' : 'Choose a screening to edit its public page.'}</p>
        {list.loading && <p role="status">{tr ? 'Yükleniyor…' : 'Loading…'}</p>}
        {!list.loading && !list.error && !own.length && <p>{tr ? 'Bu sayfada sana ait gösterim yok.' : 'No screenings of yours on this page.'}</p>}
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {own.map(work => <button key={work.publication_id} className="group min-w-0 text-left" onClick={() => select(work.publication_id)}>
                <div className="relative aspect-video overflow-hidden rounded-xl"><PublishedCover item={work} /></div>
                <span className="mt-3 flex items-center justify-between gap-2 text-lg font-medium group-hover:text-indigo-200 [overflow-wrap:anywhere]">
                    {work.title}<ArrowUpRight className="size-5 shrink-0" />
                </span>
            </button>)}
        </div>
        {list.error ? <Button onClick={() => void list.refetch()}>{tr ? 'Tekrar dene' : 'Retry'}</Button>
            : list.hasNextPage && <Button disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>{tr ? 'Önceki gösterimleri tara' : 'Check older screenings'}</Button>}
    </>;
}

type Selection = Pick<Props, 'creator' | 'tr'> & {
    id: string; busy: boolean; dirty: boolean; setBusy: (busy: boolean) => void; setDirty: (dirty: boolean) => void;
};

function SelectedScreening(props: Selection) {
    const { id, creator, tr } = props;
    const { config } = useNearAuthV2();
    const work = useQuery({ queryKey: ['studioWork', config.marketContractId, id], queryFn: () => readLivepeerPublication(id),
        retry: false, refetchOnWindowFocus: false });
    if (work.isLoading) return <p role="status">{tr ? 'Eser yükleniyor…' : 'Loading screening…'}</p>;
    if (work.isError) return <Button onClick={() => void work.refetch()}>{tr ? 'Tekrar dene' : 'Retry'}</Button>;
    if (!work.data || work.data.creator_id !== creator || work.data.availability === 'TAKEDOWN') {
        return <p role="alert">{tr ? 'Bu eseri düzenleyemezsin.' : 'This screening is unavailable for editing.'}</p>;
    }
    return <LoadDetails {...props} item={work.data} />;
}

type WorkProps = Selection & { item: LivepeerPublication };
function LoadDetails(props: WorkProps) {
    const { config } = useNearAuthV2();
    const details = useScreeningDetails(config, props.item);
    if (!details.endpoint || details.error) return <div className="space-y-3">
        <p role="alert">{props.tr ? 'Tanıtım bilgileri alınamadı.' : 'Screening details could not be loaded.'}</p>
        <Button onClick={() => void details.retry()}>{props.tr ? 'Tekrar dene' : 'Retry'}</Button>
    </div>;
    if (details.data === undefined || (details.loading && !props.dirty)) return <p role="status">{props.tr ? 'Tanıtım yükleniyor…' : 'Loading details…'}</p>;
    return <EditForm key={details.endpoint} {...props} endpoint={details.endpoint} initial={details.data} />;
}

function EditForm({ item, tr, busy, setBusy, dirty, setDirty, endpoint, initial }: WorkProps & {
    endpoint: string; initial: PublishedScreening | null;
}) {
    const { config } = useNearAuthV2();
    const client = useQueryClient();
    const approved = screeningInfo(item, config.marketContractId);
    const lang = tr ? 'tr' : 'en';
    const [current, setCurrent] = useState(initial);
    const [copy, setCopy] = useState({
        name: initial?.name ?? approved?.artist.name ?? '',
        bio: initial?.bio ?? approved?.artist.bio?.[lang] ?? '',
        synopsis: initial?.synopsis ?? approved?.work.synopsis?.[lang] ?? '',
    });
    const cover = useCover(current?.cover ? `${endpoint}&asset=cover&revision=${current.revision}` : undefined);
    const [link, setLink] = useState(initial ? initial.trailer ?? '' : approved?.work.trailer ?? '');
    const [checked, setChecked] = useState(initial?.trailer ?? '');
    const trailer = parseTrailer(link.trim());
    const invalidLink = Boolean(link.trim() && !trailer);
    const needsPreview = trailer !== null && checked !== trailer.url;
    const [error, setError] = useState('');
    const [fileError, setFileError] = useState('');
    const [checking, setChecking] = useState(false);
    const [saved, setSaved] = useState(false);
    const href = `/tickets/buy?publication=${encodeURIComponent(item.publication_id)}`;

    function changed() {
        setDirty(true);
        setSaved(false);
        setError('');
        setFileError('');
    }

    function editLink(value: string) {
        changed();
        setLink(value);
        setChecked('');
    }

    async function publish() {
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) return setError(tr ? 'Açılır pencereye izin verip tekrar dene.' : 'Allow popups and try again.');
        setBusy(true);
        setError('');
        setFileError('');
        try {
            const result = await publishDetails(config, endpoint, popup, copy, current?.revision ?? 0, cover.value, trailer?.url ?? '');
            setCurrent(result);
            client.setQueryData(['screeningDetails', endpoint], result);
            cover.set('keep');
            setLink(result.trailer ?? '');
            setDirty(false);
            setSaved(true);
        } catch (reason) {
            const code = reason instanceof Error ? reason.message : '';
            if (code === 'publish_409') await client.invalidateQueries({ queryKey: ['screeningDetails', endpoint], refetchType: 'none' });
            setError(code === 'publish_409' ? (tr ? 'Tanıtım değişmiş. Son sürümü görmek için eseri yeniden aç.' : 'Details changed. Reopen this screening to load the latest version.')
                : code === 'publish_403' ? (tr ? 'Eseri yüklediğin hesapla doğrula.' : 'Confirm with the account that uploaded this screening.')
                : (code === 'near_auth_login_cancelled' || code === 'near_auth_access_denied') ? (tr ? 'Yayınlama iptal edildi.' : 'Publishing cancelled.')
                : (tr ? 'Yayın doğrulanamadı. Gösterim sayfasını kontrol et.' : 'Could not confirm publication. Check the screening page.'));
        } finally {
            if (!popup.closed) popup.close();
            setBusy(false);
        }
    }

    return <>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Eser tanıtımı' : 'Screening details'}</h1>
        <div className="grid items-start gap-7 lg:grid-cols-2 lg:gap-12">
            <section className="min-w-0 space-y-4 lg:sticky lg:top-20 lg:order-last">
                <div className="relative isolate flex min-h-64 items-end overflow-hidden rounded-2xl p-5 sm:min-h-96 sm:p-7">
                    <ScreeningCover item={item} backdrop cover={cover.url} />
                    <div className="absolute inset-0 bg-gradient-to-t from-black via-black/55 to-transparent" />
                    <div className="relative min-w-0 space-y-2 [overflow-wrap:anywhere]">
                        <p className="flex items-center gap-2 text-xs font-medium uppercase tracking-widest text-zinc-200"><Clapperboard className="size-4" />{tr ? 'Önizleme' : 'Preview'}</p>
                        <h2 className="text-3xl font-semibold leading-tight tracking-tight sm:text-4xl">{item.title}</h2>
                        <p className="font-medium">{copy.name}</p>
                        <p className="line-clamp-4 text-sm leading-relaxed text-zinc-200">{copy.synopsis}</p>
                    </div>
                </div>
                {copy.bio && <div className="border-t border-white/15 pt-4 [overflow-wrap:anywhere]">
                    <h3 className="mb-2 text-lg font-semibold">{copy.name}</h3>
                    <p className="leading-relaxed text-zinc-300">{copy.bio}</p>
                </div>}
            </section>
            <fieldset disabled={busy} className={`${publicPage.panel} min-w-0 space-y-5`}>
                <div className="flex items-center gap-3">
                    <label className="relative flex min-h-16 grow items-center justify-center gap-3 rounded-xl border border-dashed border-spotlight/60 bg-spotlight/5 p-2 text-sm focus-within:ring-2 focus-within:ring-ring hover:bg-spotlight/10">
                        <ImagePlus className="size-5 text-spotlight" />
                        {cover.url ? (tr ? 'Kapağı değiştir' : 'Change cover') : (tr ? 'Kapak ekle' : 'Add cover')}
                        <span className="text-xs text-zinc-300">JPG · 2 MB</span>
                        <input type="file" aria-label={tr ? 'Kapak' : 'Cover'} accept="image/jpeg"
                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0" onChange={async event => {
                                const file = event.target.files?.[0];
                                event.target.value = '';
                                if (!file) return;
                                if (!file.size || file.size > maxCoverBytes || file.type !== 'image/jpeg') {
                                    setFileError(tr ? 'En fazla 2 MB boyutunda bir JPG seç.' : 'Choose a JPG up to 2 MB.');
                                    return;
                                }
                                setChecking(true);
                                setBusy(true);
                                try {
                                    (await createImageBitmap(file)).close();
                                    changed();
                                    cover.set(file);
                                } catch {
                                    setFileError(tr ? 'Dosya açılamadı. Başka bir dosya seç.' : 'Unable to preview this file. Choose another one.');
                                } finally {
                                    setChecking(false);
                                    setBusy(false);
                                }
                            }} />
                    </label>
                    {cover.url && <button aria-label={tr ? 'Kapağı kaldır' : 'Remove cover'} className="grid size-11 shrink-0 place-items-center rounded-full border border-white/30"
                        onClick={() => { changed(); cover.set('remove'); }}><X className="size-4" /></button>}
                </div>
                {checking && <p role="status">{tr ? 'Dosya kontrol ediliyor…' : 'Checking file…'}</p>}
                {fileError && <p role="alert" className={publicPage.alert}>{fileError}</p>}
                <div>
                    <label htmlFor="trailer-link" className="mb-2 flex items-center justify-between text-sm font-medium">
                        {tr ? 'Fragman bağlantısı' : 'Trailer link'}
                        <span className="font-normal text-zinc-400">{trailer?.provider ?? (tr ? 'İsteğe bağlı' : 'Optional')}</span>
                    </label>
                    <div className="relative">
                        <Link2 aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-zinc-400" />
                        <input id="trailer-link" type="url" inputMode="url" autoComplete="off" spellCheck={false} value={link}
                            placeholder="https://…" aria-invalid={invalidLink} aria-describedby="trailer-hint"
                            className={`${publicPage.field} pl-11 pr-12 aria-invalid:border-red-400`} onChange={event => editLink(event.target.value)} />
                        {link && <button type="button" aria-label={tr ? 'Fragmanı kaldır' : 'Remove trailer'} onClick={() => editLink('')}
                            className="absolute right-1 top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full hover:bg-white/10"><X className="size-4" /></button>}
                    </div>
                    {trailer ? <div className="mt-2 flex items-center gap-3">
                        <TrailerPlayer key={trailer.url} trailer={trailer} title={item.title} tr={tr}
                            onCheck={played => setChecked(played ? trailer.url : '')} />
                        <p id="trailer-hint" role="status" className="flex items-center gap-2 text-sm text-zinc-300">
                            {needsPreview ? (tr ? 'Yayımlamadan önce fragmanı oynat.' : 'Play the trailer before publishing.')
                                : <><Check className="size-4 shrink-0 text-emerald-300" />{tr ? 'Fragman hazır' : 'Trailer ready'}</>}
                        </p>
                    </div> : <p id="trailer-hint" className={invalidLink ? 'mt-2 text-sm text-red-300' : publicPage.hint}>
                        {invalidLink ? (tr ? 'YouTube, Vimeo veya doğrudan .mp4 bağlantısı gir. Adres https:// ile başlamalı. Geçici veya özel bağlantılar kullanma.' : 'Use an HTTPS YouTube, Vimeo or direct .mp4 link. Avoid temporary or private links.')
                            : (tr ? 'YouTube, Vimeo veya doğrudan MP4 bağlantısı yapıştır.' : 'Paste a YouTube, Vimeo or direct MP4 link.')}
                    </p>}
                </div>
                {(['name', 'synopsis', 'bio'] as const).map(key => {
                    const label = key === 'name' ? (tr ? 'Sanatçı adı' : 'Artist name') : key === 'synopsis' ? (tr ? 'Eser açıklaması' : 'Synopsis') : (tr ? 'Kısa biyografi' : 'Short biography');
                    const Field = key === 'name' ? 'input' : 'textarea';
                    return <label key={key} className="block">
                        <span className="mb-2 flex justify-between gap-3 text-sm font-medium">{label}{key === 'name' && ' *'}<span className="font-normal tabular-nums text-zinc-400">{copy[key].length} / {copyLimits[key]}</span></span>
                        <Field aria-label={label} required={key === 'name'} className={publicPage.field} rows={key === 'synopsis' ? 4 : 3} maxLength={copyLimits[key]} value={copy[key]}
                            onChange={event => { changed(); setCopy({ ...copy, [key]: event.target.value }); }} />
                    </label>;
                })}
                <p className="text-sm leading-relaxed text-zinc-300">{tr ? 'Hesabını doğruladığında tanıtım ve fragman bağlantısı herkese açılır. Yalnızca ücretsiz izlenebilecek bir fragman paylaş.' : 'Your details and trailer link go public as soon as you confirm your account. Only share a free preview.'}</p>
                {error && <p role="alert" className={publicPage.alert}>{error}</p>}
                {saved ? <div role="status" className="flex flex-wrap items-center gap-3">
                    <Check className="size-5 text-emerald-300" />{tr ? 'Tanıtım yayımlandı' : 'Details published'}
                    <Link href={href} className={publicPage.link}>{tr ? 'Gösterimi aç' : 'View screening'}<ArrowUpRight className="size-4" /></Link>
                </div> : <Button className="min-h-12 w-full rounded-full text-base" disabled={!dirty || !validCopy(copy) || invalidLink || needsPreview} onClick={() => void publish()}>
                    {busy && !checking ? (tr ? 'Yayımlanıyor…' : 'Publishing…') : (tr ? 'Tanıtımı yayımla' : 'Publish details')}<ArrowUpRight />
                </Button>}
            </fieldset>
        </div>
    </>;
}

function useCover(existing?: string) {
    const [edit, setEdit] = useState<{ value: CoverEdit; preview?: string }>({ value: 'keep' });
    useEffect(() => () => {
        if (edit.preview) URL.revokeObjectURL(edit.preview);
    }, [edit]);
    return {
        value: edit.value,
        url: edit.value === 'keep' ? existing : edit.preview,
        set: (value: CoverEdit) => setEdit({ value, preview: typeof value === 'string' ? undefined : URL.createObjectURL(value) }),
    };
}
