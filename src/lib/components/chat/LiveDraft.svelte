<script lang="ts">
	import { onDestroy } from 'svelte';
	import { draftsList, relayedPeers } from '$lib/stores';
	import { reading } from '$lib/stores/reading';
	import { createDraftAnnouncer } from '$lib/reading-aloud';
	import { fade } from 'svelte/transition';
	import { prefersReducedMotion } from 'svelte/motion';
	import { cn } from '$lib/utils';

	// Undefined renders the conversation stream. Null reserves the absent seat.
	let { peerId }: { peerId?: string | null } = $props();
	const panel = $derived(peerId !== undefined);
	const relay = $derived(!!peerId && $relayedPeers.includes(peerId));
	const visible = $derived(
		$draftsList.filter((d) => !$relayedPeers.includes(d.peerId) && (!panel || d.peerId === peerId))
	);
	function followWriting(node: HTMLDivElement) {
		$effect(() => {
			void visible;
			if (panel) node.scrollTop = node.scrollHeight;
		});
	}

	// The reason this product exists, staged as a first-class entry in the
	// message stream: the peer's words form exactly in the slot (and the
	// geometry) of the bubble they will become. The dot is cobalt, not
	// green: green means "online" everywhere; cobalt means the wire is hot.
	//
	// The caret is load-aware: solid and still while characters arrive,
	// breathing (in phase with the presence dot) only in silence.
	//
	// Idle drafts hold at 85% opacity, not 55%: at 55% the draft text fell
	// to ~2.5:1 (light) and ~3.1:1 (dark) against its fill; 85% keeps it at
	// >= 4.5:1 in both themes while still reading as a held breath.

	let active = $state<Record<string, boolean>>({});
	const timers: Record<string, ReturnType<typeof setTimeout>> = {};
	const lastContent: Record<string, string> = {};

	$effect(() => {
		const present = new Set(visible.map((d) => d.peerId));
		for (const draft of visible) {
			if (lastContent[draft.peerId] !== draft.content) {
				lastContent[draft.peerId] = draft.content;
				active[draft.peerId] = true;
				clearTimeout(timers[draft.peerId]);
				timers[draft.peerId] = setTimeout(() => {
					active[draft.peerId] = false;
				}, 1000);
			}
		}
		// Evict state for peers whose drafts are gone, so a fresh draft with
		// identical text still reads as activity.
		for (const peerId of Object.keys(lastContent)) {
			if (!present.has(peerId)) {
				clearTimeout(timers[peerId]);
				delete timers[peerId];
				delete lastContent[peerId];
				delete active[peerId];
			}
		}
	});

	const typingAnnouncement = $derived.by(() => {
		const names = visible.map((d) => d.senderName);
		if (names.length === 0) return '';
		if (names.length === 1) return `${names[0]} is typing`;
		if (names.length === 2) return `${names[0]} and ${names[1]} are typing`;
		return 'Several people are typing';
	});

	// Reading mode: "Show drafts steadily" (on by itself under reduced
	// motion) holds the draft at full strength: no breath, no ink-in, no
	// idle dimming. The forming text is the thing being read; it never fades.
	const steady = $derived($reading.steadyDrafts || prefersReducedMotion.current);

	// Read drafts aloud (opt-in): the peer's words, a phrase at a time.
	// Each phrase replaces the region's node, so a repeat is still heard.
	// The counter is plain, not state: the announcer can fire inside the
	// effect below, and reading state there would make it self-triggering.
	let phraseSeq = 0;
	let phrase = $state({ seq: 0, text: '' });
	const announcer = createDraftAnnouncer((text) => {
		phrase = { seq: ++phraseSeq, text };
	});

	$effect(() => {
		if (!$reading.readDraftsAloud) {
			announcer.dispose();
			return;
		}
		for (const draft of visible) announcer.update(draft.peerId, draft.senderName, draft.content);
		announcer.retain(new Set(visible.map((d) => d.peerId)));
	});

	onDestroy(() => {
		for (const timer of Object.values(timers)) clearTimeout(timer);
		announcer.dispose();
	});
</script>

<!-- Screen readers hear that someone is typing, once, not every keystroke.
     This region's text changes only when the set of typists does. -->
<p class="sr-only" aria-live="polite" aria-atomic="true">{typingAnnouncement}</p>
<!-- Present whenever the draft is, so it is registered before it speaks. -->
<p class="sr-only" aria-live="polite" aria-atomic="true" data-testid="draft-reader">
	{#if $reading.readDraftsAloud}{#key phrase.seq}<span>{phrase.text}</span>{/key}{/if}
</p>

{#if panel && !visible.length}
	<p class="writing-area text-sm text-muted-foreground">
		{!peerId ? 'No one else here' : relay ? 'Live writing unavailable on relay' : 'No live draft'}
	</p>
{/if}
{#each visible as draft (draft.peerId)}
	{@const breathing = !steady && !active[draft.peerId] && !draft.isFading}
	<!-- aria-live="off" opts the forming text out of the message list's live
	     region; it stays readable on demand, it just is not announced. -->
	<div
		use:followWriting
		class={cn(
			panel
				? 'writing-area'
				: 'mt-4 flex min-w-0 max-w-[min(78%,36rem)] flex-col items-start gap-1',
			!steady && 'transition-opacity duration-500',
			!steady && draft.isFading && 'opacity-85'
		)}
		in:fade={{ duration: steady ? 0 : 150 }}
		data-testid="draft-indicator"
		aria-live="off"
	>
		{#if !panel}
			<span
				class="ml-1 flex max-w-full items-center gap-1.5 truncate text-sm font-medium text-muted-foreground"
			>
				{draft.senderName}
				<span class={cn('h-1.5 w-1.5 rounded-full bg-draft', breathing && 'breathe')}></span>
			</span>
		{/if}
		<div class={panel ? '' : 'min-w-0 max-w-full rounded-[1.125rem] bg-wash-draft px-3.5 py-2.5'}>
			{#if draft.content.trim()}
				<p class="whitespace-pre-wrap text-base leading-[1.45] text-draft [overflow-wrap:anywhere]">
					{draft.content.slice(0, -1)}{#key draft.content}<span class={cn(!steady && 'ink-in')}
							>{draft.content.slice(-1)}</span
						>{/key}<span
						class={cn(
							'ml-0.5 inline-block h-[1.15em] w-0.5 translate-y-[0.2em] rounded-full bg-draft',
							breathing && 'breathe'
						)}
					></span>
				</p>
			{:else}
				<span
					class={cn(
						'inline-block h-[1.15em] w-0.5 translate-y-[0.2em] rounded-full bg-draft',
						breathing && 'breathe'
					)}
				></span>
			{/if}
		</div>
	</div>
{/each}

<style>
	.writing-area {
		height: clamp(2.75rem, 11dvh, 7rem);
		overflow-y: auto;
		padding-block: 0.25rem;
	}
	@media (max-width: 44rem) {
		.writing-area {
			height: 3.5rem;
		}
	}
</style>
