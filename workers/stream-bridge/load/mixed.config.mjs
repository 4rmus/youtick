// The long-running proof workload must be explicitly selected.
import local from './vitest.config.mjs';

export default {
    ...local, test: { ...local.test, include: ['load/mixed.mjs'], pool: 'forks', testTimeout: 14_400_000 },
};
