import { notFound } from 'next/navigation';
import { v2Config } from '@/lib/v2/config';

// V2 pages exist only with a complete direct or legacy sign-in profile.
export default function V2Layout({ children }: { children: React.ReactNode }) {
    if (!v2Config()) notFound();
    return children;
}
