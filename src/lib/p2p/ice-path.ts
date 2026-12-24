/** Display only. TURN still carries a full WebRTC DataChannel. */
export type IcePath = 'direct' | 'turn' | undefined;

export function selectedIcePath(report: RTCStatsReport): IcePath {
	// Each peer has a single data transport. Gathered or nominated pairs
	// alone don't tell us which route the transport actually selected.
	let selected: string | undefined;
	let legacySelected: string | undefined;
	const pairs = new Map<string, RTCIceCandidatePairStats>();
	const candidates = new Map<string, string>();
	report.forEach((stat, id) => {
		if (stat.type === 'transport' && stat.selectedCandidatePairId)
			selected = stat.selectedCandidatePairId;
		if (stat.type === 'candidate-pair') {
			pairs.set(id, stat);
			if (stat.selected === true) legacySelected = id;
		}
		if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
			candidates.set(
				id,
				stat.type === 'local-candidate' && stat.relayProtocol ? 'relay' : stat.candidateType
			);
		}
	});
	selected ??= legacySelected;
	const pair = selected && pairs.get(selected);
	if (!pair) return;
	const types = [candidates.get(pair.localCandidateId), candidates.get(pair.remoteCandidateId)];
	if (types.includes('relay')) return 'turn';
	// A peer-reflexive address can conceal a relay.
	if (types.every((type) => type === 'host' || type === 'srflx')) return 'direct';
}

export function connectedLabel(paths: (IcePath | 'relay')[]): string {
	const n = paths.length;
	if (!n) return 'Connected · just you';
	for (const path of ['relay', 'turn'] as const) {
		const count = paths.filter((p) => p === path).length;
		if (!count) continue;
		const label = path === 'relay' ? 'relayed via server' : 'via TURN relay';
		return `Connected · ${count === n ? '' : `${count} of ${n} `}${label}`;
	}
	if (paths.includes(undefined)) return 'Connected';
	return n === 1 ? 'Connected · direct' : `Connected · ${n} direct`;
}
