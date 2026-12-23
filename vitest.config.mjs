import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        globals: true,
        testTimeout: 15000,
        exclude: [...configDefaults.exclude, 'packages/*/dist/**'],
    },
});
