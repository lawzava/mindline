export const rosterKey = (roomId: string) => `mindline_roster:${roomId}`;
export const vouchersKey = (roomId: string) => `mindline_vouchers:${roomId}`;

export function forgetRoster(roomId: string): void {
	try {
		localStorage.removeItem(rosterKey(roomId));
		localStorage.removeItem(vouchersKey(roomId));
	} catch {
		/* storage blocked */
	}
}
