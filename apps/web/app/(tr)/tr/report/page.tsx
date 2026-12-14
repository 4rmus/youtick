import type { Metadata } from 'next';
import Link from 'next/link';
import { PageShell } from '@/components/PageShell';
import { COMPANY } from '@/components/legal/legal-facts';
import { ContentReportForm } from '@/app/(site)/report/ContentReportForm';
import { contentReportSiteKey } from '@/app/(site)/report/site-key';

export const metadata: Metadata = {
    title: 'İçerik bildir',
    description: 'youtick’teki bir videonun veya sanatçı sayfasının incelenmesini ya da kaldırılmasını iste.',
    alternates: { canonical: '/tr/report', languages: { en: '/report', tr: '/tr/report', 'x-default': '/report' } },
};

const link = 'text-emerald-300 underline-offset-2 hover:underline';

export default function TurkishReportPage() {
    return <PageShell className="max-w-2xl space-y-8 text-zinc-300">
        <header className="space-y-4">
            <h1 className="text-3xl font-bold text-white">İçerik bildir</h1>
            <p>Bir videonun veya sanatçı sayfasının incelenmesini ya da kaldırılmasını isteyebilirsin. Her bildirimi ekibimiz okur.</p>
            <p className="text-sm text-zinc-400">Birisi acil tehlikedeyse önce polise başvur. Çocukların cinsel istismarını içeren materyalleri ayrıca <a className={link} href="https://report.iwf.org.uk/" target="_blank" rel="noreferrer">Internet Watch Foundation</a> üzerinden bildirebilirsin.</p>
        </header>
        <section className="space-y-3">
            <h2 className="text-xl font-semibold text-white">Kimler bildirim yapabilir?</h2>
            <p>Eserin, markan, görüntün veya sesin izinsiz kullanıldıysa sen ya da temsilcin bildirim yapabilir. Yasa dışı, zararlı veya saldırgan görünen, kişisel verileri açığa çıkaran ya da tanıtımıyla uyuşmayan içerikleri herkes bildirebilir.</p>
        </section>
        <section className="space-y-3">
            <h2 className="text-xl font-semibold text-white">Hangi bilgiler gerekli?</h2>
            <ul className="list-disc space-y-2 pl-5">
                <li>İçeriğin bağlantısı ve videodaki ilgili dakika ve saniye.</li>
                <li>Sorunun açıklaması ve içeriğin neden <Link className={link} href="/terms#creators">koşullara (İngilizce)</Link> veya yasalara aykırı olduğunu düşündüğün.</li>
                <li>Hak ihlali varsa ilgili eser veya hak, varsa özgün eserin bağlantısı ve temsil ettiğin kişinin adı.</li>
                <li>Adın ve sana ulaşabileceğimiz bir e-posta adresi.</li>
            </ul>
        </section>
        <section className="space-y-3">
            <h2 className="text-xl font-semibold text-white">Bildirimden sonra ne olur?</h2>
            <p>Ekibimiz bildirimi inceler ve gerekirse senden ek bilgi ister. İçerik koşullara veya yasalara aykırı görünüyorsa erişimi kısıtlayabilir veya içeriği kaldırabiliriz. Video sağlayıcısının içeriği kaldırması zaman alabilir.</p>
            <p>Yanıt verebilmesi için bildirimin içeriğini sanatçıyla paylaşabiliriz. İznin veya yasal bir zorunluluk olmadıkça e-posta adresini paylaşmayız. Sonucu sana e-postayla bildiririz.</p>
            <p>Kaldırılan bir esere bilet aldıysan <Link className={link} href="/refund-policy#takedown">ilgili koşulları (İngilizce)</Link> inceleyebilirsin.</p>
        </section>
        <section className="space-y-4">
            <h2 className="text-xl font-semibold text-white">Bildirim gönder</h2>
            <ContentReportForm tr siteKey={contentReportSiteKey()} />
            <p className="text-xs leading-relaxed text-zinc-400">Bildirimin youtick’e e-postayla iletilir. Web hizmeti bir kopyasını saklamaz. Cloudflare e-postayı iletir ve güvenlik kontrolü ile istek sınırı için ağ adresini alır. Bilgilerini yalnızca bildirimi incelemek için kullanırız. Veri sorumlusu {COMPANY.name}. Hakların için <Link className={link} href="/privacy">gizlilik bildirimine (İngilizce)</Link> bakabilirsin. Bize <a className={link} href={`mailto:${COMPANY.reportsEmail}`}>{COMPANY.reportsEmail}</a> adresinden de ulaşabilirsin.</p>
        </section>
    </PageShell>;
}
