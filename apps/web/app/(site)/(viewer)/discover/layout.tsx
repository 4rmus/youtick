import type { Metadata } from 'next';
import { appTitle } from '@/app/(site)/app-title';
import { v2Config } from '@/lib/v2/config';

const metadata: Metadata = {
    description: 'Explore films, concert recordings and special screenings from independent creators. Get access with a digital ticket.',
    openGraph: {
        title: 'Discover Works | youtick',
        description: 'Explore independent films, concert recordings and special screenings on youtick.',
    },
    twitter: {
        title: 'Discover Works | youtick',
        description: 'Explore digital-ticketed works from independent creators.',
    },
};

export async function generateMetadata(): Promise<Metadata> {
    const title = v2Config() ? await appTitle('/discover', 'Discover Works') : 'Discover Works';
    return { ...metadata, title };
}

export default function DiscoverLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    return children;
}
