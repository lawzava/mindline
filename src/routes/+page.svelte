<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { version } from '$app/environment';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import CodeCheck from '$lib/components/CodeCheck.svelte';
	import DeviceLock from '$lib/components/DeviceLock.svelte';
	import { user, recentRooms } from '$lib/stores';
	import TypingDemo from '$lib/components/TypingDemo.svelte';
	import { onMount } from 'svelte';
	import { createRoomKey, parseKeyFragment, toKeyFragment } from '$lib/crypto/keys';
	import { handOffRoomKey } from '$lib/crypto/handoff';
	import { deviceLock } from '$lib/stores/lock';
	import { get } from 'svelte/store';
	import { getOrCreateIdentity, loadRoomKeys, loadRatchetState } from '$lib/crypto/keystore';
	import { Plus, ArrowRight } from 'lucide-svelte';
	import { toast } from 'svelte-sonner';

	let joinRoomId = $state('');

	function extractRoomId(input: string): string {
		const trimmed = input.trim();
		if (!trimmed) return '';

		// Handle full URLs (e.g. https://mindline.chat/<roomId>#k=...)
		try {
			const url = new URL(trimmed);
			const last = url.pathname.split('/').filter(Boolean).pop();
			return (last ?? '').trim();
		} catch {
			// Not a full URL; fall through.
		}

		// Handle partial URLs without scheme (e.g. mindline.chat/<roomId>)
		if (trimmed.includes('/')) {
			const withoutQuery = trimmed.split(/[?#]/)[0];
			const last = withoutQuery.split('/').filter(Boolean).pop();
			return (last ?? '').trim();
		}

		// Bare room id, possibly with the key fragment pasted along
		return trimmed.split('#')[0];
	}

	/** Preserve a pasted '#k=...' so the join carries the room key. */
	function extractKeyFragment(input: string): string {
		const hashIndex = input.indexOf('#');
		if (hashIndex === -1) return '';
		const fragment = input.slice(hashIndex + 1).trim();
		return /^k=[A-Za-z0-9_-]+$/.test(fragment) ? `#${fragment}` : '';
	}

	function ensureUser() {
		if (!$user.initialized) {
			user.initialize($user.name || 'Anonymous', crypto.randomUUID());
		}
	}

	async function createRoom() {
		ensureUser();
		// The fragment carries the room key; it never reaches any server.
		// Rooms made here start closed, and their id commits to this device's
		// key: joiners can check who founded it (PROTOCOL.md §3.8).
		const [{ NEW_ROOM_KEY }, { founderRoomId }, identity] = await Promise.all([
			import('$lib/p2p/admission'),
			import('$lib/p2p/roster'),
			getOrCreateIdentity()
		]);
		const { roomId: id, salt } = await founderRoomId(identity.spki);
		sessionStorage.setItem(NEW_ROOM_KEY, JSON.stringify({ roomId: id, salt }));
		const key = createRoomKey();
		// A locked device keeps the key out of the address bar and history (§4).
		if (get(deviceLock) === 'unlocked') {
			handOffRoomKey(id, key);
			await goto(resolve('/[roomId]', { roomId: id }));
			return;
		}
		await goto(resolve(`/${id}#${toKeyFragment(key)}`));
	}

	async function joinRoom() {
		// Validate on submit, not by disabling the button: a disabled-until-valid
		// button drops the click that lands in the same tick as the paste (before
		// Svelte re-renders), which read as "pasting the link does nothing".
		const room = extractRoomId(joinRoomId);
		const fragment = extractKeyFragment(joinRoomId);
		const key = fragment ? parseKeyFragment(fragment) : null;
		const validRoom = /^[A-Za-z0-9_-]+$/.test(room);
		if (validRoom && joinRoomId.trim() === room) {
			// A bare code can reopen local history, never start a fresh join.
			const saved = await loadRoomKeys(room).catch(() => null);
			if (saved && (await loadRatchetState(room).catch(() => null))) {
				ensureUser();
				await goto(resolve('/[roomId]', { roomId: room }));
				return;
			}
		}
		if (!validRoom || !key) {
			toast.error('Paste the full invite link, including #k=…', { id: 'invite-required' });
			return;
		}

		ensureUser();
		if (get(deviceLock) === 'unlocked') {
			handOffRoomKey(room, key);
			await goto(resolve('/[roomId]', { roomId: room }));
			return;
		}
		await goto(resolve(`/${room}${fragment}`));
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			joinRoom();
		}
	}

	// Buttons do nothing before hydration; rendering them disabled until
	// mount keeps tests and assistive tech honest about it.
	let ready = $state(false);

	onMount(() => {
		ready = true;
	});
</script>

<svelte:head>
	<title>Mindline</title>
</svelte:head>

<div class="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-5 py-7 sm:py-12">
	<div class="my-auto w-full max-w-lg shrink-0 space-y-6 sm:space-y-8">
		<!-- The promise, stated then demonstrated -->
		<div class="space-y-3">
			<h1
				class="text-balance text-[2rem] font-semibold leading-[1.08] tracking-[-0.045em] sm:text-[2.875rem]"
			>
				See each other think.
			</h1>
			<p class="text-[1.0625rem] leading-relaxed text-muted-foreground">
				Chat as the words take shape. Share each edit live, or write privately until you send.
			</p>
		</div>

		<TypingDemo />

		<!-- One action -->
		<div class="space-y-5">
			<Button
				onclick={createRoom}
				disabled={!ready}
				class="elevate-bar h-12 w-full rounded-[0.875rem] text-base font-semibold"
				size="lg"
				data-testid="create-room-btn"
			>
				<Plus class="mr-2 h-5 w-5" />
				Start a room
			</Button>

			<div class="flex gap-2">
				<Input
					type="text"
					placeholder="Paste a full invite link"
					aria-label="Full invite link"
					autocapitalize="none"
					spellcheck={false}
					bind:value={joinRoomId}
					onkeydown={handleKeydown}
					class="h-12 flex-1 rounded-[0.875rem] text-base md:h-12"
					data-testid="join-room-input"
				/>
				<Button
					onclick={joinRoom}
					disabled={!ready}
					variant="secondary"
					class="h-12 shrink-0 rounded-[0.875rem]"
					data-testid="join-room-btn"
				>
					Join <span class="sr-only">room</span><ArrowRight class="size-4" />
				</Button>
			</div>
		</div>

		<!-- Rooms this device has been in (local only, never synced) -->
		{#if $recentRooms.length > 0}
			<div class="space-y-2.5">
				<h2 class="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
					Recent rooms
				</h2>
				{#await import('$lib/components/RecentRooms.svelte') then { default: RecentRooms }}
					<RecentRooms />
				{:catch}
					<p role="alert">Could not load recent rooms. Reload to try again.</p>
				{/await}
			</div>
		{/if}

		<p class="px-1 text-sm leading-relaxed text-muted-foreground">
			End-to-end encrypted. No accounts. No central message history.
		</p>
		<DeviceLock />
		<!-- The build is reproducible from this commit: anyone can check that the
		     code served here is the code published (docs/BUNDLE_VERIFICATION.md). -->
		<!-- eslint-disable svelte/no-navigation-without-resolve -->
		<p class="px-1 text-xs text-muted-foreground" data-testid="build-version">
			Build <span class="tabular-nums">{version.slice(0, 7)}</span> ·
			<a
				href="https://github.com/lawzava/mindline/blob/main/docs/BUNDLE_VERIFICATION.md"
				target="_blank"
				rel="noopener noreferrer"
				class="underline underline-offset-2 hover:text-foreground">verify this code</a
			>
			{#if /^[0-9a-f]{40}$/.test(version)}
				or <CodeCheck />
			{/if}
		</p>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
	</div>
</div>
