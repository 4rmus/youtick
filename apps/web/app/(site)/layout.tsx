import '../globals.css';
import { Instrument_Sans, Inter } from 'next/font/google';
import { RootShell } from '@/components/RootShell';
import { siteMetadata } from '@/lib/site-metadata';

const sans = Instrument_Sans({ subsets: ['latin'], axes: ['wdth'], variable: '--font-instrument-sans' });
const brand = Inter({ subsets: ['latin'], weight: '700', variable: '--font-brand-inter' });

export const metadata = siteMetadata;

export default function RootLayout({ children }: { children: React.ReactNode }) {
    return <RootShell lang="en" fontClassName={`${sans.variable} ${brand.variable}`}>{children}</RootShell>;
}
