<script lang="ts">
	import { tick } from 'svelte';
	import MessageBubble from './MessageBubble.svelte';
	import { historyPin, historyStart, pageSize, type HistoryPin } from './history-window';
	import LiveDraft from './LiveDraft.svelte';
	import { Button } from '$lib/components/ui/button';
	import { userId, draftsList, peerCount, connectionStatus } from '$lib/stores';
	import { admission } from '$lib/p2p';
	import InviteQr from '$lib/components/InviteQr.svelte';
	import { inviteUrl, copyInvite } from '$lib/share';
	import { ArrowDown, Timer, Link, QrCode } from 'lucide-svelte';
	import { timerEventText } from '$lib/disappearing';
	import type { Message } from '$lib/types/message';

	interface Props {
		messages: Message[];
		together?: boolean;
		onEdit?: (messageId: string, newContent: string) => void;
		onDelete?: (messageId: string) => void;
		onReaction?: (messageId: string, emoji: string) => void;
		onReply?: (message: Message) => void;
	}

	let { messages, together = false, onEdit, onDelete, onReaction, onReply }: Props = $props();

	// Quotes render from local history; the wire only carries the id.
	const byId = $derived(new Map(messages.map((m) => [m.id, m])));
	function quoteOf(id: string | null) {
		if (!id) return undefined;
		const m = byId.get(id);
		if (!m || m.message_type === 'Deleted') return null;
		return {
			name: m.sender_id === $userId ? 'You' : m.sender_name,
			text: m.attachment ? m.attachment.name : m.content
		};
	}
	let scrollRef = $state<HTMLDivElement | null>(null);
	let atBottom = $state(true);
	let contentRef = $state<HTMLDivElement | null>(null);

	// Follow the newest page until the reader scrolls up. Pin its first
	// message then, so arrivals don't evict what the reader is looking at.
	let pinned = $state<HistoryPin | null>(null);
	const start = $derived(historyStart(messages, pinned));
	const visible = $derived(messages.slice(start));

	async function showEarlier() {
		const el = scrollRef;
		if (!el || !start) return;
		const anchor = contentRef?.querySelector<HTMLElement>('[data-history-item]');
		const top = anchor?.getBoundingClientRect().top;
		atBottom = false;
		pinned = historyPin(messages[Math.max(0, start - pageSize)]);
		await tick();
		if (anchor && top !== undefined) el.scrollTop += anchor.getBoundingClientRect().top - top;
		handleScroll();
	}

	async function revealQuote(id: string) {
		const index = messages.findIndex((message) => message.id === id);
		if (index < 0) return;
		atBottom = false;
		if (index < start) pinned = historyPin(messages[Math.max(0, index - 5)]);
		await tick();
		const target = document.getElementById(`msg-${id}`);
		if (!target) return;
		target.scrollIntoView({ block: 'center' });
		handleScroll();
		target.classList.add('reply-target');
		setTimeout(() => target.classList.remove('reply-target'), 1200);
	}

	// Messages already present at mount render statically; only later
	// arrivals get the one-shot entry animation.
	const mountedAt = Date.now();

	// Phone-to-phone invite: the QR carries the full link, key included.
	// Read at reveal time and dropped from the DOM on hide; once someone
	// joins it closes, so a peer leaving never re-shows the key unasked.
	let qrInvite = $state<string | null>(null);
	const showInvite = $derived(
		$connectionStatus === 'connected' &&
			messages.length === 0 &&
			$draftsList.length === 0 &&
			$peerCount === 0 &&
			!$admission.pending.size &&
			!$admission.forked
	);

	function toggleQr() {
		qrInvite = qrInvite ? null : inviteUrl();
	}

	$effect(() => {
		if (!showInvite) qrInvite = null;
	});

	const GROUP_WINDOW_MS = 60_000;

	function sameGroup(a: Message | undefined, b: Message | undefined): boolean {
		if (!a || !b) return false;
		return a.sender_id === b.sender_id && Math.abs(b.timestamp - a.timestamp) < GROUP_WINDOW_MS;
	}

	function dayChanged(a: Message | undefined, b: Message): boolean {
		if (!a) return true;
		return new Date(a.timestamp).toDateString() !== new Date(b.timestamp).toDateString();
	}

	function dayLabel(timestamp: number): string {
		const date = new Date(timestamp);
		const today = new Date();
		const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
		if (date.toDateString() === today.toDateString()) return 'Today';
		if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
		return date.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' });
	}

	// The latch: when a live draft from a peer becomes their sent message,
	// the bubble cools in place instead of popping in. Track which senders
	// had a draft moments ago (drafts are keyed by peerId; messages may
	// carry an app-level sender id, so names are tracked too).
	const recentDrafts: Record<string, number> = Object.create(null);
	$effect(() => {
		const now = Date.now();
		for (const d of $draftsList) {
			recentDrafts[d.peerId] = now;
			recentDrafts[`name:${d.senderName}`] = now;
		}
	});

	function latchesIn(message: Message): boolean {
		const seen =
			recentDrafts[message.sender_id] ?? recentDrafts[`name:${message.sender_name}`] ?? 0;
		return Date.now() - seen < 1500;
	}

	function handleScroll() {
		const el = scrollRef;
		if (!el) return;
		atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
		pinned = atBottom ? null : historyPin(visible[0]);
	}

	function toBottom() {
		// Effects and ResizeObserver run after layout changes. Waiting another
		// frame lets a queued scroll event see the new height at the old
		// position and mistake incoming messages for a reader scrolling up.
		if (atBottom) scrollRef?.scrollTo({ top: scrollRef.scrollHeight, behavior: 'instant' });
	}

	// Follow the stream only when the reader is already at the bottom
	// (no force-scroll while reading history). Drafts
	// growing also keep the view pinned. Instant, not smooth: drafts
	// update per keystroke, and overlapping smooth scrolls animate
	// continuously — a main jank source on phones. Your own new message
	// always brings you back down, as in every messenger.
	let lastCount: number | null = null;
	$effect(() => {
		void $draftsList;
		const count = messages.length;
		const ownNew =
			lastCount !== null && count > lastCount && messages[count - 1]?.sender_id === $userId;
		lastCount = count;
		if (ownNew) {
			atBottom = true;
			pinned = null;
		}
		if (scrollRef && (atBottom || ownNew)) toBottom();
	});

	// Images and media decode after their message renders and push the
	// latest line below the fold; keep the view pinned while at the bottom.
	$effect(() => {
		if (!contentRef) return;
		const observer = new ResizeObserver(() => {
			if (atBottom) toBottom();
		});
		observer.observe(contentRef);
		return () => observer.disconnect();
	});
</script>

<div class="relative min-h-0 flex-1 overflow-hidden" data-testid="message-list">
	<div
		bind:this={scrollRef}
		data-message-scroll
		onscroll={handleScroll}
		class="mx-auto h-full max-w-3xl overflow-y-auto px-3 py-4 sm:px-4"
		aria-live="polite"
		aria-label="Messages"
	>
		{#if messages.length === 0 && (together || $draftsList.length === 0)}
			<!-- min-h, not h: with the QR open on a short phone screen the
			     block must grow and scroll, not overflow above the fold. -->
			<div class="flex min-h-full items-center justify-center px-2 py-4">
				{#if showInvite}
					<!-- The one-time accent spend that creates the second person. -->
					<div class="flex w-full max-w-sm flex-col items-center gap-5 text-center">
						<div class="space-y-2">
							<h1 class="text-2xl font-semibold tracking-tight">Invite someone</h1>
							<p class="text-sm leading-relaxed text-muted-foreground">
								{$admission.approving
									? 'New guests need approval. Keep this room open while they join.'
									: 'Anyone with the link can join. Share it only with people you trust.'}
							</p>
						</div>
						<div class="flex flex-wrap justify-center gap-2">
							<Button onclick={() => copyInvite()} class="h-11 gap-2 px-4" data-testid="invite-btn">
								<Link class="size-4" /> Copy invite link
							</Button>
							<Button
								variant="ghost"
								onclick={toggleQr}
								class="h-11 gap-2 px-3 text-muted-foreground"
								aria-expanded={qrInvite !== null}
								aria-controls={qrInvite ? 'invite-qr' : undefined}
								data-testid="invite-qr-toggle"
							>
								<QrCode class="size-4" />{qrInvite ? 'Hide QR code' : 'Show QR code'}
							</Button>
						</div>
						{#if qrInvite}
							<div id="invite-qr" class="flex w-full flex-col items-center gap-2">
								<InviteQr value={qrInvite} />
								<p class="text-xs text-muted-foreground">
									This code is the key. Show it only to the person joining.
								</p>
							</div>
						{/if}
					</div>
				{:else if $connectionStatus !== 'connected'}
					<p class="text-center text-sm text-muted-foreground">Waiting for a connection.</p>
				{:else if $peerCount && !$admission.pending.size}
					<p class="text-center text-sm text-muted-foreground">
						{together ? 'Sent messages will appear here.' : 'Say hello.'}
					</p>
				{/if}
			</div>
		{:else}
			<div class="flex flex-col pb-1" bind:this={contentRef}>
				{#if start > 0}
					<Button variant="ghost" class="self-center" onclick={showEarlier}>
						Show earlier messages
					</Button>
				{/if}
				{#each visible as message, i (message.id)}
					{#if dayChanged(visible[i - 1], message)}
						<div class="my-6 flex items-center gap-3" role="separator">
							<span class="h-px flex-1 bg-border"></span>
							<span class="text-xs font-medium text-muted-foreground">
								{dayLabel(message.timestamp)}
							</span>
							<span class="h-px flex-1 bg-border"></span>
						</div>
					{/if}
					{#if typeof message.timer === 'number'}
						<!-- A timer event is a room setting, shown as a line, not a bubble.
						     An unsigned copy sets nothing (§4), so it shows nothing. -->
						{#if !message.unsigned}
							<p
								data-history-item
								class="my-3 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground"
								data-testid="timer-event"
							>
								<Timer class="h-3 w-3 shrink-0" aria-hidden="true" />
								{timerEventText(
									message.sender_id === $userId ? 'You' : message.sender_name,
									message.timer
								)}
							</p>
						{/if}
					{:else}
						<MessageBubble
							{message}
							isMe={message.sender_id === $userId}
							groupedAbove={sameGroup(visible[i - 1], message)}
							groupedBelow={sameGroup(message, visible[i + 1])}
							sameSenderAbove={i > 0 && visible[i - 1].sender_id === message.sender_id}
							animate={message.local_timestamp > mountedAt}
							settle={message.sender_id !== $userId &&
								message.local_timestamp > mountedAt &&
								latchesIn(message)}
							{onEdit}
							{onDelete}
							{onReaction}
							{onReply}
							{revealQuote}
							quoted={quoteOf(message.reply_to)}
						/>
					{/if}
				{/each}
				<!-- Live drafts land where the sent message will appear -->
				{#if !together}<LiveDraft />{/if}
			</div>
		{/if}
	</div>
	{#if !atBottom && messages.length > 0}
		<Button
			variant="secondary"
			size="icon"
			onclick={() => {
				atBottom = true;
				pinned = null;
				toBottom();
			}}
			class="absolute bottom-3 right-3 h-10 w-10 rounded-full border border-border"
			aria-label="Jump to latest"
		>
			<ArrowDown class="h-4 w-4" />
		</Button>
	{/if}
</div>
