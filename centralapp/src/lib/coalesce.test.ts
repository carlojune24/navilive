import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coalesce } from './coalesce';

describe('coalesce', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('sends the first ping at once and a burst as one trailing ping', () => {
		const send = vi.fn();
		const c = coalesce(send, 250);
		c.ping();
		expect(send).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 10; i++) c.ping();
		expect(send).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(250);
		expect(send).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(250); // the trailing send opened a window of its own; nothing new came in it
		expect(send).toHaveBeenCalledTimes(2);
	});
	it('after a quiet window the next ping is immediate again', () => {
		const send = vi.fn();
		const c = coalesce(send, 250);
		c.ping();
		vi.advanceTimersByTime(300);
		c.ping();
		expect(send).toHaveBeenCalledTimes(2);
	});
	it('stop drops a pending trailing ping', () => {
		const send = vi.fn();
		const c = coalesce(send, 250);
		c.ping();
		c.ping();
		c.stop();
		vi.advanceTimersByTime(1000);
		expect(send).toHaveBeenCalledTimes(1);
	});
});
