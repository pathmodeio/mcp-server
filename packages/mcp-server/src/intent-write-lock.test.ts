import { describe, it, expect } from 'vitest';
import { withIntentFileLock } from './intent-write-lock';

/**
 * The in-process write lock. The smoke suite drives the built server with two
 * answer_product_choice calls in one tick (Fieldnote run 7); this file shows the mechanism that
 * check relies on: a read-modify-write with an await inside loses an update without the lock and
 * keeps it with one.
 */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('withIntentFileLock', () => {
    it('a read-modify-write split by an await loses an update without the lock and keeps it with one', async () => {
        const increment = async (state: { n: number }) => {
            const read = state.n;
            await tick(); // where the server awaits the client's roots between its read and its write
            state.n = read + 1;
        };
        const bare = { n: 0 };
        await Promise.all([increment(bare), increment(bare)]);
        expect(bare.n).toBe(1);

        const locked = { n: 0 };
        await Promise.all([withIntentFileLock(() => increment(locked)), withIntentFileLock(() => increment(locked))]);
        expect(locked.n).toBe(2);
    });

    it('runs work in arrival order, each after the previous settles', async () => {
        const order: string[] = [];
        const a = withIntentFileLock(async () => { order.push('a:start'); await tick(); await tick(); order.push('a:end'); return 'a'; });
        const b = withIntentFileLock(async () => { order.push('b:start'); order.push('b:end'); return 'b'; });
        expect(await Promise.all([a, b])).toEqual(['a', 'b']);
        expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    });

    it('a rejection reaches its caller and does not block the next write', async () => {
        const failed = withIntentFileLock(async () => { throw new Error('refused'); });
        const next = withIntentFileLock(async () => 'ran');
        await expect(failed).rejects.toThrow('refused');
        expect(await next).toBe('ran');
    });

    it('a synchronous throw inside work is a rejection, not a crash', async () => {
        const thrown = withIntentFileLock(() => { throw new Error('sync'); });
        await expect(thrown).rejects.toThrow('sync');
        expect(await withIntentFileLock(async () => 1)).toBe(1);
    });
});
