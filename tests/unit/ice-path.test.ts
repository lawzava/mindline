import { describe, expect, it } from 'vitest';
import { connectedLabel, selectedIcePath } from '$lib/p2p/ice-path';

function stats(local: string, remote: string) {
	return new Map<string, object>([
		['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
		['pair', { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' }],
		['a', { type: 'local-candidate', candidateType: local }],
		['b', { type: 'remote-candidate', candidateType: remote }],
		['unused', { type: 'local-candidate', candidateType: 'relay' }]
	]);
}

describe('selected ICE path', () => {
	it('recognizes local TURN via relayProtocol even with a peer-reflexive remote', () => {
		const report = stats('prflx', 'prflx');
		report.set('a', { type: 'local-candidate', candidateType: 'prflx', relayProtocol: 'udp' });
		expect(selectedIcePath(report)).toBe('turn');
	});

	it('does not claim direct for peer-reflexive candidates', () => {
		expect(selectedIcePath(stats('host', 'prflx'))).toBeUndefined();
		expect(selectedIcePath(stats('prflx', 'host'))).toBeUndefined();
		expect(selectedIcePath(stats('relay', 'prflx'))).toBe('turn');
	});

	it('uses the selected pair flag only when no transport names a pair', () => {
		const report = stats('host', 'srflx');
		report.set('legacy', {
			type: 'candidate-pair',
			selected: true,
			localCandidateId: 'unused',
			remoteCandidateId: 'b'
		});
		expect(selectedIcePath(report)).toBe('direct');
		report.delete('transport');
		expect(selectedIcePath(report)).toBe('turn');
	});

	it('checks both ends and follows a changed selection', () => {
		const report = stats('host', 'srflx');
		expect(selectedIcePath(report)).toBe('direct');
		report.set('pair2', {
			type: 'candidate-pair',
			localCandidateId: 'unused',
			remoteCandidateId: 'b'
		});
		report.set('transport', { type: 'transport', selectedCandidatePairId: 'pair2' });
		expect(selectedIcePath(report)).toBe('turn');
		expect(selectedIcePath(stats('prflx', 'relay'))).toBe('turn');
	});

	it('does not infer direct from incomplete or unselected candidates', () => {
		const report = stats('host', 'host');
		report.delete('transport');
		expect(selectedIcePath(report)).toBeUndefined();
		const incomplete = stats('host', 'host');
		incomplete.delete('b');
		expect(selectedIcePath(incomplete)).toBeUndefined();
		expect(selectedIcePath(stats('host', 'unknown'))).toBeUndefined();
	});
});

describe('connected label', () => {
	it('only claims direct when all paths are known direct', () => {
		expect(connectedLabel([])).toBe('Connected · just you');
		expect(connectedLabel([undefined])).toBe('Connected');
		expect(connectedLabel(['direct', undefined])).toBe('Connected');
		expect(connectedLabel(['direct'])).toBe('Connected · direct');
		expect(connectedLabel(['direct', 'direct'])).toBe('Connected · 2 direct');
	});

	it('distinguishes TURN from the limited signaling relay', () => {
		expect(connectedLabel(['turn'])).toBe('Connected · via TURN relay');
		expect(connectedLabel(['direct', 'turn'])).toBe('Connected · 1 of 2 via TURN relay');
		expect(connectedLabel(['relay'])).toBe('Connected · relayed via server');
		expect(connectedLabel(['turn', 'relay'])).toBe('Connected · 1 of 2 relayed via server');
	});
});
