import { appTitle } from '@/app/(site)/app-title';
import { PageShell } from '@/components/PageShell';
import { UploadForm } from '@/components/v2/UploadForm';

export async function generateMetadata() {
    return { title: await appTitle('/studio', 'Upload a screening'), robots: { index: false, follow: false } };
}

export default function StudioPage() {
    return <PageShell><UploadForm /></PageShell>;
}
