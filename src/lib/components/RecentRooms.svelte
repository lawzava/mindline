<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { recentRooms, user, type RecentRoom } from '$lib/stores';
	import { senderHue } from '$lib/utils';
	import { Input } from '$lib/components/ui/input';
	import { Pencil, X, Check, CornerUpLeft } from 'lucide-svelte';
	import { onMount } from 'svelte';
	import { loadRoomMessages } from '$lib/storage/messages';
	import { forgetOfflinePage } from '$lib/storage/burn';
	import { previewOf } from '$lib/preview';
	import { nextExpiry } from '$lib/disappearing';

	// The last line said in each of the most recent rooms, decrypted from this
	// device's history for display only (never stored).
	const PREVIEWED = 10;
	let previews = $state<Record<string, string>>({});
	onMount(() => {
		let cancelled = false;
		let wake: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			let soonest: number | null = null;
			const next: Record<string, string> = {};
			for (const room of $recentRooms.slice(0, PREVIEWED)) {
				try {
					const list = await loadRoomMessages(room.id);
					if (cancelled) return;
					const line = previewOf(list, $user.id);
					if (line) next[room.id] = line;
					const due = nextExpiry(list);
					if (due !== null && (soonest === null || due < soonest)) soonest = due;
				} catch {
					/* no keys or history on this device: show the time only */
				}
				previews = { ...next };
			}
			// A disappearing message must not linger here as the last line said.
			if (soonest !== null) {
				wake = setTimeout(() => void refresh(), Math.min(soonest - Date.now(), 3_600_000));
			}
		};
		void refresh();
		return () => {
			cancelled = true;
			clearTimeout(wake);
		};
	});

	let editingId = $state<string | null>(null);
	let editValue = $state('');
	let editRef = $state<HTMLInputElement | null>(null);

	function ensureUser() {
		if (!$user.initialized) {
			user.initialize($user.name || 'Anonymous', crypto.randomUUID());
		}
	}

	function rejoin(room: RecentRoom) {
		if (editingId) return;
		ensureUser();
		// The on-device keystore opens the room; only entries from older
		// versions (not yet migrated) still carry a fragment.
		const fragment = room.key ? `#${room.key}` : '';
		goto(resolve(`/${room.id}${fragment}`));
	}

	function startEdit(room: RecentRoom, event: Event) {
		event.stopPropagation();
		editingId = room.id;
		editValue = room.name;
		queueMicrotask(() => editRef?.focus());
	}

	function saveEdit(id: string) {
		recentRooms.rename(id, editValue);
		editingId = null;
	}

	function cancelEdit() {
		editingId = null;
		editValue = '';
	}

	function remove(id: string, event: Event) {
		event.stopPropagation();
		if (editingId === id) editingId = null;
		recentRooms.remove(id);
		// Its page, kept for offline use, would still name the room.
		void forgetOfflinePage(id).catch(() => {});
	}

	function label(room: RecentRoom): string {
		return room.name || `Room ${room.id.slice(0, 8)}`;
	}

	function initial(room: RecentRoom): string {
		return label(room).trim().charAt(0).toUpperCase() || '#';
	}

	function relativeTime(ts: number): string {
		const minutes = Math.floor((Date.now() - ts) / 60000);
		if (minutes < 1) return 'just now';
		if (minutes < 60) return `${minutes}m ago`;
		const hours = Math.floor(minutes / 60);
		if (hours < 24) return `${hours}h ago`;
		const days = Math.floor(hours / 24);
		if (days < 7) return `${days}d ago`;
		return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
	}
</script>

<ul class="space-y-1.5" data-testid="recent-rooms">
	{#each $recentRooms as room (room.id)}
		<li>
			<div
				class="group flex items-center gap-3 rounded-[0.875rem] border border-border/70 bg-card px-2.5 py-2 text-left outline-ring/50 transition-colors hover:border-border hover:bg-accent/60"
				data-testid="recent-room"
			>
				<!-- Per-room tinted monogram, same shade language as chat bylines -->
				<span
					class="peer-shade peer-name grid h-9 w-9 shrink-0 place-items-center rounded-full text-sm font-semibold"
					style={`--u-hue:${senderHue(room.id)}`}
					aria-hidden="true"
				>
					{initial(room)}
				</span>

				{#if editingId === room.id}
					<Input
						bind:ref={editRef}
						bind:value={editValue}
						class="h-9 flex-1"
						placeholder="Name this room"
						aria-label="Room name"
						onclick={(e) => e.stopPropagation()}
						onkeydown={(e) => {
							e.stopPropagation();
							if (e.key === 'Enter') saveEdit(room.id);
							if (e.key === 'Escape') cancelEdit();
						}}
					/>
					<button
						onclick={(e) => {
							e.stopPropagation();
							saveEdit(room.id);
						}}
						class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-primary hover:bg-accent"
						aria-label="Save room name"
					>
						<Check class="h-4 w-4" />
					</button>
					<button
						onclick={(e) => {
							e.stopPropagation();
							cancelEdit();
						}}
						class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent"
						aria-label="Cancel rename"
					>
						<X class="h-4 w-4" />
					</button>
				{:else}
					<button
						onclick={() => rejoin(room)}
						class="min-w-0 flex-1 rounded-sm text-left outline-ring/50"
						aria-label={`Rejoin ${label(room)}`}
					>
						<span class="block truncate text-sm font-medium">{label(room)}</span>
						<span class="flex min-w-0 gap-1 text-xs text-muted-foreground">
							{#if previews[room.id]}
								<span class="min-w-0 truncate" data-testid="room-preview">{previews[room.id]}</span>
								<span aria-hidden="true">·</span>
							{/if}
							<span class="shrink-0">{relativeTime(room.lastActive)}</span>
						</span>
					</button>
					<button
						onclick={(e) => startEdit(room, e)}
						class="grid h-10 w-10 shrink-0 place-items-center rounded-md text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
						aria-label={`Rename room: ${label(room)}`}
					>
						<Pencil class="h-3.5 w-3.5" />
					</button>
					<button
						onclick={(e) => remove(room.id, e)}
						class="grid h-10 w-10 shrink-0 place-items-center rounded-md text-muted-foreground transition-opacity hover:bg-accent hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
						aria-label={`Remove room from this list: ${label(room)}`}
					>
						<X class="h-4 w-4" />
					</button>
					<CornerUpLeft
						class="h-4 w-4 shrink-0 text-muted-foreground/70 transition-transform group-hover:-translate-x-0.5"
						aria-hidden="true"
					/>
				{/if}
			</div>
		</li>
	{/each}
</ul>
