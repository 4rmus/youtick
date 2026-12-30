'use client';

import { STUDIO_DOMAIN } from '../../../../protocol/youtick-market-v2/direct-studio';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { NEAR_CONFIG } from '@/lib/constants';
import { formatUsdc } from '@/lib/media-publication';
import { testnetWalletAccount, walletCall, walletConfigured, type DirectWallet } from '@/lib/v2/direct-wallet';
import type { StudioKey } from '@/lib/v2/direct-studio';
import type { V2Config } from '@/lib/v2/config';
import type { ViewContract } from '@/lib/v2/tickets';
import { DirectWalletButton } from './DirectWalletButton';
import { useNearAuthV2 } from './NearAuthV2Provider';

const gas = '100000000000000';
const withdrawalKey = (market: string, wallet: string) => `youtick.studio.withdrawal:${market}:${wallet}`;

async function payoutState(view: ViewContract, config: V2Config, studio: StudioKey, wallet?: DirectWallet) {
    const market = config.marketContractId;
    const creator = { creator_id: studio.creatorId };
    const bound = await view<string | null>(market, 'get_creator_wallet', creator);
    if (bound === null) {
        const ready = await view(market, 'can_bind_creator_wallet', creator);
        if (typeof ready !== 'boolean') throw new Error('payout_unavailable');
        if (config.direct?.googleRecoveryEnabled) {
            const managed = await view(market, 'is_google_studio_recovery', creator);
            if (typeof managed !== 'boolean') throw new Error('payout_unavailable');
            if (managed) {
                const authority = await view<{ epoch: number; creator_public_key: string } | null>(market, 'get_studio_authority', creator);
                if (!authority || !Number.isSafeInteger(authority.epoch) || authority.epoch < 0
                    || authority.creator_public_key !== studio.publicKey) throw new Error('payout_unavailable');
                if (authority.epoch > 0) return { bound, ready: false, balance: null, publishingOnly: true };
            }
        }
        return { bound, ready, balance: null };
    }
    if (!testnetWalletAccount(bound)) throw new Error('payout_unavailable');
    if (bound !== wallet?.accountId) return { bound, ready: false, balance: null };
    const balance = await view<string>(market, 'get_creator_balance', { creator_id: bound });
    if (typeof balance !== 'string' || !/^(0|[1-9][0-9]{0,38})$/.test(balance)) throw new Error('payout_unavailable');
    return { bound, ready: false, balance, unresolved: localStorage.getItem(withdrawalKey(market, bound)) !== null };
}

/** Recheck both authorities immediately before an explicit wallet action. A pending transaction is never retried here. */
export async function submitStudioPayout(input: {
    view: ViewContract; config: V2Config; studio: StudioKey; wallet: DirectWallet;
    action: 'bind' | 'withdraw'; expectedBalance: string | null; signal: AbortSignal;
}) {
    const { config, view, wallet, studio, signal, expectedBalance } = input;
    const market = config.marketContractId;
    if (!walletConfigured(config) || !testnetWalletAccount(wallet.accountId) || wallet.accountId === studio.creatorId
        || wallet.accountId === market || wallet.publicKey === studio.publicKey) throw new Error('payout_unavailable');
    const fresh = await payoutState(view, config, studio, wallet);
    if (input.action === 'bind' ? !fresh.ready || fresh.bound !== null
        : fresh.bound !== wallet.accountId || !fresh.balance || fresh.balance === '0' || expectedBalance !== fresh.balance) {
        throw new Error('payout_changed');
    }
    const storage = await view<{ total: string } | null>(NEAR_CONFIG.usdcContractId, 'storage_balance_of', { account_id: wallet.accountId });
    if (!storage || typeof storage.total !== 'string' || !/^[1-9][0-9]{0,38}$/.test(storage.total)) throw new Error('payout_storage');
    signal.throwIfAborted();
    if (input.action === 'withdraw') {
        // Reserve this wallet across reloads and Studio tabs. The on-chain debit can
        // still be rolled back by the transfer callback, so never report it as settled here.
        const marker = withdrawalKey(market, wallet.accountId);
        if (localStorage.getItem(marker) !== null) throw new Error('wallet_pending');
        localStorage.setItem(marker, 'pending');
        if (localStorage.getItem(marker) !== 'pending') throw new Error('payout_unavailable');
        try {
            await walletCall(wallet, market, 'withdraw_creator_balance', {}, gas, '0', undefined, signal);
        } catch (error) {
            if (error instanceof Error && error.message === 'wallet_changed') localStorage.removeItem(marker);
            throw error;
        }
        return;
    }
    if (await view(market, 'resolve_studio_creator', { creator_public_key: studio.publicKey }) !== studio.creatorId) {
        throw new Error('payout_changed');
    }
    signal.throwIfAborted();
    const expires = String(Date.now() + 240_000);
    const signature = await studio.sign([STUDIO_DOMAIN, config.auth.network, market, 'bind_creator_wallet',
        studio.creatorId, wallet.accountId, expires].join('\n'));
    signal.throwIfAborted();
    await walletCall(wallet, market, 'bind_creator_wallet', {
        creator_public_key: studio.publicKey, expires_at_ms: expires, signature,
    }, gas, '1', undefined, signal);
}

export function DirectStudioPayout({ tr }: { tr: boolean }) {
    const { config, session } = useNearAuthV2();
    const [open, setOpen] = useState(false);
    if (session.status !== 'signed_in' || !session.studio || !walletConfigured(config)) return null;
    return <details className="mx-auto max-w-5xl rounded-2xl border border-white/10 px-4 text-sm text-zinc-300"
        onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="min-h-11 cursor-pointer py-3 font-medium text-white">
            {tr ? 'USDC satışları ve kazançlar' : 'USDC sales and payouts'}
        </summary>
        {open && <PayoutActions tr={tr} key={JSON.stringify([session.studio.publicKey, session.wallet?.accountId, session.wallet?.publicKey])} studio={session.studio} wallet={session.wallet} />}
    </details>;
}

function PayoutActions({ tr, studio, wallet }: { tr: boolean; studio: StudioKey; wallet?: DirectWallet }) {
    const { view, config } = useNearAuthV2();
    const [approved, setApproved] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const active = useRef<AbortController | null>(null);
    useEffect(() => () => active.current?.abort(), []);
    const state = useQuery({
        queryKey: ['studioPayout', config.marketContractId, studio.creatorId, wallet?.accountId ?? ''],
        queryFn: () => payoutState(view, config, studio, wallet), retry: false, gcTime: 0,
    });

    async function submit(action: 'bind' | 'withdraw') {
        if (active.current || !wallet || !state.data || (action === 'bind' && !approved)) return;
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        setApproved(false);
        setNotice('');
        try {
            await submitStudioPayout({ config, view, studio, wallet, action,
                signal: controller.signal, expectedBalance: state.data.balance });
            if (!controller.signal.aborted) setNotice('pending');
        } catch (error) {
            if (!controller.signal.aborted) setNotice(error instanceof Error && error.message === 'payout_storage' ? 'storage'
                : error instanceof Error && error.message === 'wallet_pending' ? 'pending' : 'error');
        } finally {
            if (!controller.signal.aborted) {
                await state.refetch();
                active.current = null;
                setBusy(false);
            }
        }
    }

    const { bound, ready, balance } = state.data ?? {};
    const client = useQueryClient();
    useEffect(() => {
        // An immutable binding confirmed by Market can unlock this wallet's fee selector immediately.
        if (bound && bound === wallet?.accountId) {
            client.setQueryData(['studioWallet', config.marketContractId, studio.creatorId, bound], bound);
        }
    }, [bound, wallet?.accountId, client, config.marketContractId, studio.creatorId]);
    const unresolved = !!(state.data && 'unresolved' in state.data && state.data.unresolved);
    const pending = unresolved || (notice === 'pending' && !bound);
    const disabled = busy || state.isFetching || state.isError || pending;
    return <div className="space-y-3 pb-4 [overflow-wrap:anywhere]">
        {state.isError ? <p role="alert">{tr ? 'Ödeme bilgileri alınamadı.' : 'Could not check payout details.'}</p>
            : !state.data ? <p role="status">{tr ? 'Kontrol ediliyor…' : 'Checking…'}</p>
            : bound ? <p>{tr ? 'Kazanç cüzdanı' : 'Payout wallet'} · {bound}</p>
            : 'publishingOnly' in state.data && state.data.publishingOnly ? <p>{tr
                ? 'Google ile kurtarılan Stüdyoya yeni kazanç cüzdanı bağlanamaz.'
                : 'A Google-recovered Studio cannot link a new payout wallet.'}</p>
            : !ready && <p>{tr ? 'Önce kartla ödediğin bir video yüklemesini başlat. USDC satışları şu anda kapalı.'
                : 'USDC sales are closed. Start a card-paid upload before connecting a payout wallet.'}</p>}
        {(bound || ready) && <DirectWalletButton tr={tr} disabled={busy} studio />}
        {ready && wallet && <>
            <label className="flex min-h-11 items-start gap-3">
                <input type="checkbox" className="mt-1 shrink-0" disabled={disabled} checked={approved} onChange={e => setApproved(e.target.checked)} />
                <span>{tr ? `Tüm USDC satışlarım için ${wallet.accountId} adresini kalıcı olarak seçiyorum. Bu adres herkese açık olacak ve değiştirilemeyecek.`
                    : `Permanently use ${wallet.accountId} for all my USDC sales. This address will be public and cannot be changed.`}</span>
            </label>
            <Button disabled={disabled || !approved} className="min-h-11 whitespace-normal" onClick={() => void submit('bind')}>
                {tr ? 'Cüzdanımla onayla' : 'Confirm with my wallet'}
            </Button>
        </>}
        {wallet && bound && wallet.accountId !== bound && <p role="alert">
            {tr ? 'Devam etmek için kazanç cüzdanını bağla.' : 'Connect the payout wallet to continue.'}
        </p>}
        {balance && <Button disabled={disabled || balance === '0'} className="min-h-11 max-w-full whitespace-normal"
            onClick={() => void submit('withdraw')}>
            {tr ? `${formatUsdc(balance).replace('.', ',')} USDC çek` : `Withdraw ${formatUsdc(balance)} USDC`}
        </Button>}
        {busy && <p role="status">{tr ? 'Cüzdan onayı bekleniyor…' : 'Waiting for wallet approval…'}</p>}
        {pending && <p role="status">{tr ? 'İşlemi yinelemeden önce cüzdan geçmişini ve bakiyeni kontrol et.'
            : 'Check your wallet history and balance before trying again.'}</p>}
        {unresolved && wallet && <Button variant="outline" disabled={busy || state.isFetching} className="min-h-11 max-w-full whitespace-normal"
            onClick={() => {
                localStorage.removeItem(withdrawalKey(config.marketContractId, wallet.accountId));
                setNotice('');
                void state.refetch();
            }}>
            {tr ? 'Önceki çekimin sonucunu doğruladım' : 'I verified the previous withdrawal outcome'}
        </Button>}
        {notice === 'storage' && <p role="alert">{tr ? 'Önce cüzdanında USDC alımını etkinleştir.' : 'Enable receiving USDC in your wallet first.'}</p>}
        {notice === 'error' && <p role="alert">{tr ? 'İşlem onaylanmadı. Cüzdanını kontrol et.' : 'Approval failed. Check your wallet.'}</p>}
        <Button variant="outline" disabled={busy || state.isFetching} className="min-h-11" onClick={() => void state.refetch()}>
            {tr ? 'Durumu kontrol et' : 'Check status'}
        </Button>
    </div>;
}
