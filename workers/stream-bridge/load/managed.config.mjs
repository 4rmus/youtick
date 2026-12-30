// Opt in separately from both the checkout workload and the ZK experiment.
import local from './vitest.config.mjs';

export default {
    ...local, test: { ...local.test, include: ['load/managed.mjs'] },
};
