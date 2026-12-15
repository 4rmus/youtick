import { appTitle } from '@/app/(site)/app-title';
import { PageShell } from '@/components/PageShell';
import { UploadForm } from '@/components/v2/UploadForm';
import { PreviewScreen } from '@/components/v2/PreviewScreen';
import { isScreenPreview } from '@/lib/v2/config';

export async function generateMetadata() {
    return { title: await appTitle('/studio', 'Upload a screening'), robots: { index: false, follow: false } };
}

export default function StudioPage() {
    if (isScreenPreview('/studio')) return <PreviewScreen screen="studio" />;
    return <PageShell><UploadForm /></PageShell>;
}
