'use client';

import { useState } from 'react';
import { Wallet } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { walletConfigured } from '@/lib/v2/direct-wallet';
import { useNearAuthV2 } from './NearAuthV2Provider';

export function DirectWalletButton({ tr, disabled = false, studio = false }: { tr: boolean; disabled?: boolean; studio?: boolean }) {
    const { config, session, connectWallet, disconnectWallet } = useNearAuthV2();
    const [pending, setPending] = useState(false);
    const [failed, setFailed] = useState(false);
    if (session.status !== 'signed_in' || !walletConfigured(config)) return null;
    const wallet = session.wallet;
    async function toggle() {
        if (pending || disabled) return;
        setPending(true);
        setFailed(false);
        try {
            if (wallet) disconnectWallet();
            else await connectWallet();
        } catch {
            setFailed(true);
        } finally {
            setPending(false);
        }
    }
    return <div className="min-w-0 space-y-2 text-sm text-zinc-300">
        {wallet ? <p className="break-all">{tr ? 'Bağlı cüzdan' : 'Connected wallet'} · {wallet.accountId}</p>
            : studio ? <p>{tr ? 'Sanatçı ödemeleri için kendi NEAR testnet cüzdanını bağla. İlk imza USDC biletlerini de açar. Ödeme adresini ayrıca onaylayacaksın.'
                : 'Connect your own NEAR testnet wallet for payouts. The first signature also unlocks your USDC tickets. You confirm the payout address separately.'}</p>
            : <p>{tr ? 'USDC biletlerini açmak için aynı NEAR testnet cüzdanını ve imza anahtarını kullan. İmza isteğini yalnızca bu sitede onayla.'
                : 'Use the same NEAR testnet wallet and signing key to unlock your USDC tickets. Approve the message only on this site.'}</p>}
        <Button type="button" variant="outline" className="min-h-11 max-w-full gap-2 whitespace-normal"
            disabled={disabled || pending} onClick={() => void toggle()}>
            <Wallet className="size-4" aria-hidden="true" />
            {pending ? (tr ? 'Bekleniyor…' : 'Waiting…') : wallet ? (tr ? 'Cüzdan bağlantısını kes' : 'Disconnect wallet')
                : (tr ? 'NEAR cüzdanı bağla' : 'Connect NEAR wallet')}
        </Button>
        {failed && <p role="alert" className="text-amber-200">{tr
            ? 'Cüzdan bağlanamadı. Bu tarayıcıda tek bir uyumlu NEAR testnet cüzdanını etkinleştir ve tekrar dene.'
            : 'Wallet connection failed. Enable one compatible NEAR testnet wallet in this browser and try again.'}</p>}
    </div>;
}
