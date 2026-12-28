// Opt-in only. Never load developer or deployment variables from disk.
export default {
    envDir: false,
    test: { include: ['load/*.test.mjs'], environment: 'node', testTimeout: 1_200_000,
        reporters: ['verbose'], fileParallelism: false },
};
