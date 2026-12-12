import { expect, test } from 'vitest';
import { historyStart } from '$lib/components/chat/history-window';

const rows = Array.from({ length: 130 }, (_, i) => ({ id: `row-${i}`, timestamp: i }));

test('the initial window follows the last 50 rows as new messages arrive', () => {
	expect(historyStart(rows.slice(0, 40), null)).toBe(0);
	expect(historyStart(rows.slice(0, 129), null)).toBe(79);
	expect(historyStart(rows, null)).toBe(80);
});

test('expanded history stays pinned across inserts and expiry of the oldest visible row', () => {
	const pin = rows[30];
	const inserted = [{ id: 'older', timestamp: -1 }, ...rows];
	expect(inserted[historyStart(inserted, pin)].id).toBe('row-30');
	const remaining = inserted.filter((row) => row.timestamp < 30 || row.timestamp > 32);
	expect(remaining[historyStart(remaining, pin)].id).toBe('row-33');
});

test('prefer the exact id, but do not drop timestamp ties when that id expires', () => {
	const pin = rows[30];
	const tied = [
		...rows.slice(0, 30),
		{ ...pin, id: 'z' },
		pin,
		{ ...pin, id: 'a' },
		...rows.slice(31)
	];
	expect(historyStart(tied, pin)).toBe(31);
	const remaining = tied.filter((row) => row.id !== pin.id);
	expect(historyStart(remaining, pin)).toBe(30);
});
