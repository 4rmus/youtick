import { NearAuthV2Provider } from '@/components/v2/NearAuthV2Provider';
import { v2Config } from '@/lib/v2/config';

// Keep the session mounted through Discover, which also works without V2.
export default function ViewerLayout({ children }: { children: React.ReactNode }) {
    return v2Config() ? <NearAuthV2Provider>{children}</NearAuthV2Provider> : children;
}
