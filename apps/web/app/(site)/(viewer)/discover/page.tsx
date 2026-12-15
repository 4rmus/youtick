import { DiscoverView } from '@/components/discover/DiscoverView';
import { RuntimeClosed } from '@/components/RuntimeClosed';
import { v2Config } from '@/lib/v2/config';
import { FEATURE_FLAGS, NEAR_CONFIG } from '@/lib/constants';

export default function DiscoverPage() {
    const config = v2Config();
    if (!config || config.marketContractId !== NEAR_CONFIG.marketContractId
        || (!FEATURE_FLAGS.enableStream && !FEATURE_FLAGS.enableDerivedReadModel)) {
        return <RuntimeClosed />;
    }
    return <DiscoverView />;
}
