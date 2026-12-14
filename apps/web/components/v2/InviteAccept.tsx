'use client';

import Link from 'next/link';
import { CheckCircle2, Clapperboard, Gift } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { studioEnabled } from '@/lib/v2/config';
import { ScreenState } from '@/components/ScreenState';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { formatUsdc } from '@/lib/livepeer-publication';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { SignInPanel } from './SignInPanel';

const INVITE_ERRORS: Record<string, string> = {
    invite_unavailable: 'This invite link is no longer valid. Ask youtick for a new one.',
    invite_already_used: 'This account has already used an invite.',
    relayer_pending: 'Your invite credit is still being sent. Check again in a few minutes.',
    tx_needs_review: 'Your invite credit is being checked by youtick. You do not need to do anything.',
};

const INVITE_ERRORS_TR: Record<string, string> = {
    invite_unavailable: 'Bu davet bağlantısı artık geçerli değil. youtick’ten yeni bir bağlantı iste.',
    invite_already_used: 'Bu hesapla daha önce bir davet kullandın.',
    relayer_pending: 'Davet kredin aktarılıyor. Birkaç dakika sonra tekrar kontrol et.',
    tx_needs_review: 'youtick davet kredini kontrol ediyor. Şu anda bir şey yapmana gerek yok.',
};

export function InviteAccept({ code }: { code: string | null }) {
    const { turkish: tr } = useBrowserLanguages();
    const { config, session, invite } = useNearAuthV2();
    const valid = Boolean(code && /^yt_[A-Za-z0-9_-]{24}$/.test(code));
    if (!valid) {
        return <ScreenState icon={<Gift className="h-7 w-7" />} title={tr ? 'Davet bağlantısı geçersiz' : 'Invite link not recognised'}
            description={tr ? 'Bağlantıyı sana gönderildiği gibi aç veya youtick’ten yeni bir bağlantı iste.' : 'Open the link exactly as you received it, or ask youtick for a new one.'} />;
    }
    if (session.status === 'signed_in' && invite) {
        const studio = studioEnabled(config.marketContractId) && <Button asChild>
            <Link href="/studio"><Clapperboard aria-hidden="true" />{tr ? 'Stüdyo’ya git' : 'Go to Studio'}</Link>
        </Button>;
        if ('error' in invite) {
            return <ScreenState icon={<Gift className="h-7 w-7" />} title={tr ? 'Hesabın hazır' : 'Your account is ready'}
                actions={invite.error === 'invite_already_used' && studio}
                description={tr ? INVITE_ERRORS_TR[invite.error] ?? 'Davet kredisi eklenemedi. youtick ile iletişime geç.'
                    : INVITE_ERRORS[invite.error] ?? 'The invite credit could not be added. Please contact youtick.'} />;
        }
        return <ScreenState tone="success" actions={studio} icon={<CheckCircle2 className="h-7 w-7" />} title={tr ? 'youtick’e hoş geldin' : 'Welcome to youtick'}
            description={tr ? `Hesabın hazır. Hesabına ${formatUsdc(invite.amountMicro).replace('.', ',')} USDC yükleme kredisi eklendi.`
                : `Your account is ready and ${formatUsdc(invite.amountMicro)} USDC of upload credit has been added.`} />;
    }
    return <ScreenState icon={<Gift className="h-7 w-7" />} title={tr ? 'Eserini youtick’te yayımlamaya davetlisin' : 'You are invited to publish on youtick'}
        description={tr ? 'Hesabını oluşturmak için giriş yap. Daveti kabul ettiğinde hesabına yükleme kredisi eklenir. Cüzdana ihtiyacın yok.' : 'Sign in to create your account. The invite adds upload credit to it; you do not need a wallet.'}>
        <div className="mt-6 flex justify-center"><SignInPanel turkish={tr} label={tr ? 'Daveti kabul et · Google veya geçiş anahtarı' : 'Accept invite with Google or a passkey'} inviteCode={code!} /></div>
    </ScreenState>;
}
