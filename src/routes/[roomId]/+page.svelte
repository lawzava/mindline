<script lang="ts">
	import { page } from '$app/state';
	import { goto, replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount, onDestroy } from 'svelte';
	import { MessageList, MessageInput, ConnectionStatus } from '$lib/components/chat';
	import {
		currentRoomId,
		currentRoomMessages,
		messages,
		user,
		mediaConsent,
		recentRooms,
		peerNames,
		connectedPeers
	} from '$lib/stores';
	import { peopleLabel } from '$lib/presence';
	import LiveDraft from '$lib/components/chat/LiveDraft.svelte';
	import { clearRoomMessages, loadRoomMessages, saveRoomMessages } from '$lib/storage/messages';
	import { burnRoomData, forgetOfflinePage } from '$lib/storage/burn';
	import { version } from '$app/environment';
	import { rememberRoom } from '$lib/offline';
	import { burnRoomBlobs } from '$lib/media/blob-store';
	import {
		initializeP2P,
		JoinRejectedError,
		disconnectP2P,
		applyReaction,
		broadcastChat,
		broadcastTyping,
		broadcastEdit,
		broadcastDelete,
		broadcastReaction,
		getP2PConfig,
		getSessionDeviceId,
		getTestConfig,
		isTestMode,
		isMobileDevice,
		setupVisibilityHandler,
		cleanupVisibilityHandler,
		setupNetworkHandler,
		cleanupNetworkHandler,
		setupPageLifecycleHandlers,
		cleanupPageLifecycleHandlers,
		NoRoomKeyError,
		RoomKeyMismatchError,
		announceName,
		admission,
		admitPeer,
		denyPeer,
		setRoomApproval,
		setMembersAdmit,
		setChains,
		sendMediaMessage,
		acceptMediaTransfer,
		declineMediaTransfer
	} from '$lib/p2p';
	import type { Message } from '$lib/types/message';
	import { toast } from 'svelte-sonner';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import * as AlertDialog from '$lib/components/ui/alert-dialog';
	import * as Popover from '$lib/components/ui/popover';
	import {
		ChevronLeft,
		Share2,
		EllipsisVertical,
		Loader2,
		Sun,
		Moon,
		Link,
		Bell,
		BellOff,
		Flame,
		DoorClosed,
		Users,
		KeyRound,
		Timer
	} from 'lucide-svelte';
	import {
		TIMER_CHOICES,
		nextExpiry,
		nextTimerTimestamp,
		roomTimer,
		timerLabel,
		timerNotice,
		withoutExpired
	} from '$lib/disappearing';
	import { copyInvite, rememberInvite, shareInvite } from '$lib/share';
	import ReadingSettings from '$lib/components/ReadingSettings.svelte';
	import { loadInviteKey } from '$lib/crypto/keystore';
	import { deviceLock, lockReady } from '$lib/stores/lock';
	import { LockedError, isUnlocked } from '$lib/crypto/lock';
	import { peekRoomKey } from '$lib/crypto/handoff';
	import { parseKeyFragment, toKeyFragment } from '$lib/crypto/keys';
	import { clearBurned, isBurned } from '$lib/storage/tombstone';
	import { toggleMode, mode } from 'mode-watcher';
	import { claimRoomTab, takeOverRoomTab, type RoomTab } from '$lib/tab-lock';
	import {
		notificationsWanted,
		notifyArrival,
		setNotificationsWanted,
		unseenSince
	} from '$lib/attention';

	// Get room ID from URL params
	const roomId = $derived(page.params.roomId);
	let isLoading = $state(true);
	let isSending = $state(false);
	let showBurnDialog = $state(false);
	let isKnocking = $state(false);
	let isKeyMismatch = $state(false);
	// Another tab of this browser holds the room (see $lib/tab-lock).
	let isOtherTab = $state(false);
	// This device burned the room; the URL still carries its old key.
	let isBurnedHere = $state(false);
	let roomTab: RoomTab | null = null;
	// Each entry into the room gets a number; stepping back ends the current
	// one, so an entry still awaiting keys or signaling cannot go live later.
	let entry = 0;
	let rejection = $state('');
	let destroyed = false;

	// A burn in another tab must evacuate this one too: its in-memory keys
	// would otherwise re-persist the history the burn just deleted.
	let burnChannel: BroadcastChannel | null = null;

	onMount(async () => {
		if (!roomId) {
			isLoading = false;
			return;
		}
		// A locked device opens nothing: the layout shows the lock instead,
		// and this page mounts again once the passkey opens it (§4).
		if ((await lockReady()) === 'locked' || destroyed) return;

		try {
			burnChannel = new BroadcastChannel('mindline_burn');
			burnChannel.onmessage = async (event) => {
				if (!roomId || event.data?.roomId !== roomId) return;
				const burnedRoomId = roomId;
				entry++;
				disconnectP2P();
				try {
					// A write may have committed after the other tab deleted its media,
					// but before this notification arrived. Cancel first, then erase it.
					await Promise.all([
						clearRoomMessages(burnedRoomId),
						burnRoomBlobs(burnedRoomId),
						forgetOfflinePage(burnedRoomId)
					]);
					toast.info('This room was burned in another tab');
				} catch (error) {
					console.error('[Room] cross-tab burn cleanup failed:', error);
					toast.error('Burn incomplete: some data may remain on this device.');
				}
				messages.clearRoom(burnedRoomId);
				recentRooms.remove(burnedRoomId);
				if (destroyed || roomId !== burnedRoomId) return;
				currentRoomId.clear();
				goto(resolve('/'));
			};
		} catch {
			/* BroadcastChannel unsupported: single-tab burn only */
		}

		// Ensure user is initialized
		if (!$user.initialized) {
			user.initialize($user.name || 'Anonymous', crypto.randomUUID());
		}
		waitingName = $user.name === 'Anonymous' ? '' : $user.name;

		const id = roomId;
		if ((parseKeyFragment(window.location.hash) || peekRoomKey(id)) && (await isBurned(id))) {
			isBurnedHere = true;
			isLoading = false;
			return;
		}
		if (!destroyed && id === roomId) await claimAndEnter(id);
	});

	/** Take the room's tab lock if free, then enter; otherwise wait politely. */
	async function claimAndEnter(id: string) {
		const tab = await claimRoomTab(id, stepBack);
		if (destroyed || roomId !== id) {
			tab?.release();
			return;
		}
		roomTab = tab;
		if (!roomTab) {
			isOtherTab = true;
			isLoading = false;
			return;
		}
		await enterRoom(id);
	}

	async function openBurnedAgain() {
		if (!roomId) return;
		const id = roomId;
		await clearBurned(id);
		isBurnedHere = false;
		isLoading = true;
		await claimAndEnter(id);
	}

	/** Load history and connect. Runs only while this tab holds the room. */
	async function enterRoom(id: string) {
		const mine = ++entry;
		rejection = '';
		const current = () => mine === entry && !destroyed && roomId === id;
		try {
			currentRoomId.set(id);

			// Load existing messages from storage (decrypted with stored keys)
			const stored = await loadRoomMessages(id);
			if (!current()) return;
			if (stored.length > 0) {
				messages.setRoomMessages(id, stored);
			}

			// Initialize P2P connection with environment-aware config
			let p2pConfig = getP2PConfig();
			const isMobile = isMobileDevice();
			try {
				if (isMobile) {
					console.log('[Room] Mobile device detected - using optimized P2P config');
				}
				// Merge test config if fastConnect=true is in URL (for E2E tests)
				if (isTestMode()) {
					console.log('[Room] Test mode detected - using fast connect config');
					p2pConfig = { ...p2pConfig, ...getTestConfig() };
				}
				await initializeP2P(id, p2pConfig);
				if (!current()) return;
			} catch (error) {
				if (!current()) return;
				if (error instanceof JoinRejectedError) {
					rejection = error.message;
					disconnectP2P();
					releaseRoom();
					return;
				}
				if (error instanceof LockedError) {
					// Another tab turned the lock on: show the lock, not an empty room.
					deviceLock.set('locked');
					releaseRoom();
					return;
				}
				if (error instanceof NoRoomKeyError) {
					// No key in the URL and none stored: this device can't read
					// the room. Honest state, no silent empty-room creation.
					isKnocking = true;
					releaseRoom();
					return;
				}
				if (error instanceof RoomKeyMismatchError) {
					// Refuse rather than adopt: the stored room and its history
					// stay under their own key (PROTOCOL.md §1.2).
					isKeyMismatch = true;
					releaseRoom();
					return;
				}
				// P2P failed but app still works in local mode
				console.warn('P2P initialization failed (running in local mode):', error);
				toast.warning(
					"P2P connection failed. Running in local mode - messages won't sync with others."
				);
			}
			// A local session may later connect on return online or manual retry.
			if (isMobile) {
				setupVisibilityHandler(id, p2pConfig);
				setupNetworkHandler(id, p2pConfig);
			}
			setupPageLifecycleHandlers(id);
		} catch (error) {
			console.error('Failed to join room:', error);
			toast.error('Failed to join room');
		} finally {
			if (current()) isLoading = false;
			// Remember this room locally (for the landing "Recent rooms" list) once
			// we're actually in it — never for the knocking state, where we have no
			// key and never entered. The key fragment is stored so rejoin is one tap.
			if (current() && !isKnocking && !isKeyMismatch && !rejection) {
				// With the lock on, the key is saved sealed; the address bar must not
				// keep a copy in browser history (§4). Invites still copy from the menu.
				if (window.location.hash && isUnlocked()) {
					// An empty URL reference keeps the current path and query but drops the hash.
					replaceState('', page.state);
				}
				recentRooms.record(id, Date.now());
				void rememberRoom(version, current);
				void loadInviteKey(id).then((raw) => raw && rememberInvite(id, toKeyFragment(raw)));
			}
		}
	}

	/** Tear down this tab's live session; history stays on the device. */
	function closeSession() {
		cleanupVisibilityHandler();
		cleanupNetworkHandler();
		cleanupPageLifecycleHandlers();
		disconnectP2P();
	}

	/** A tab that cannot use the room must not keep others out of it. */
	function releaseRoom() {
		roomTab?.release();
		roomTab = null;
	}

	/** Another tab took the room over: go quiet here until asked back. */
	function stepBack() {
		roomTab = null;
		entry++;
		closeSession();
		isOtherTab = true;
		isLoading = false;
	}

	async function useHere() {
		if (!roomId) return;
		const id = roomId;
		isOtherTab = false;
		isLoading = true;
		const tab = await takeOverRoomTab(id, stepBack);
		if (destroyed || roomId !== id) {
			tab.release();
			return;
		}
		roomTab = tab;
		await enterRoom(id);
	}

	onDestroy(() => {
		destroyed = true;
		burnChannel?.close();
		burnChannel = null;
		closeSession();
		roomTab?.release();
		roomTab = null;
	});

	// Background attention: count peer messages that arrive while this tab is
	// hidden, show them in the title, and optionally raise a notification.
	let hiddenSince = $state<number | null>(null);
	let notifyOn = $state(false);
	const unseen = $derived(
		hiddenSince === null
			? { count: 0, latestSender: null }
			: unseenSince($currentRoomMessages, $user.id, hiddenSince)
	);
	let notifiedCount = 0;

	onMount(() => {
		notifyOn = notificationsWanted();
		// A tab opened in the background starts counting at once.
		hiddenSince = document.hidden ? Date.now() : null;
		const onVisibility = () => {
			hiddenSince = document.hidden ? Date.now() : null;
			notifiedCount = 0;
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => document.removeEventListener('visibilitychange', onVisibility);
	});

	$effect(() => {
		const { count, latestSender } = unseen;
		if (count > notifiedCount && latestSender && roomId) {
			notifyArrival(roomId, roomLabel, latestSender);
		}
		notifiedCount = count;
	});

	async function toggleNotifications() {
		notifyOn = await setNotificationsWanted(!notifyOn);
		if (!notifyOn && typeof Notification !== 'undefined' && Notification.permission === 'denied') {
			toast.error('Notifications are blocked for this site in your browser settings.');
		}
	}

	// The message being answered, if any (M5 replies).
	let replyTarget = $state<{ id: string; name: string; text: string } | null>(null);

	function startReply(message: Message) {
		replyTarget = {
			id: message.id,
			name: message.sender_id === $user.id ? 'yourself' : message.sender_name,
			text: message.attachment ? message.attachment.name : message.content
		};
	}

	/** A message from this device, ready to store and broadcast. */
	function ownMessage(room: string, content: string, extra: Partial<Message>): Message {
		return {
			id: crypto.randomUUID(),
			sender_id: $user.id,
			sender_name: $user.name,
			message_type: 'Text',
			content,
			timestamp: Date.now(),
			room_id: room,
			status: 'Sent',
			edited: false,
			edit_timestamp: null,
			original_content: null,
			reply_to: null,
			reactions: {},
			mentions: [],
			local_timestamp: Date.now(),
			delivery_attempts: 0,
			size_bytes: new TextEncoder().encode(content).length,
			sender_device: getSessionDeviceId() ?? undefined,
			...extra
		};
	}

	// Disappearing messages (PROTOCOL.md §4): the room's timer is the
	// latest signed timer event; new messages carry it as their lifetime.
	const timer = $derived(roomTimer($currentRoomMessages));

	function setDisappearing(ms: number) {
		if (!roomId || ms === timer) return;
		const content = timerNotice(ms);
		const message = ownMessage(roomId, content, {
			message_type: 'Timer',
			timer: ms,
			timestamp: nextTimerTimestamp(messages.getRoomMessages(roomId))
		});
		messages.addMessage(roomId, message);
		void saveRoomMessages(roomId, messages.getRoomMessages(roomId));
		broadcastChat(content, message.id);
	}

	function sweepExpired(id: string) {
		const { kept, expired } = withoutExpired(messages.getRoomMessages(id));
		if (expired.length === 0) return;
		messages.setRoomMessages(id, kept);
		// The save also deletes the stored page copy and the media (§4).
		void saveRoomMessages(id, kept);
	}

	// Each message goes when its time comes, whoever is looking. The tick
	// re-runs this after every wake-up, including the hourly ones that find
	// nothing due yet.
	let sweepTick = $state(0);
	$effect(() => {
		void sweepTick;
		const id = roomId;
		const list = $currentRoomMessages;
		if (!id) return;
		if (withoutExpired(list).expired.length > 0) {
			sweepExpired(id);
			return;
		}
		const next = nextExpiry(list);
		if (next === null) return;
		// Capped: long timers re-arm hourly instead of trusting one huge delay.
		const handle = setTimeout(
			() => {
				sweepExpired(id);
				sweepTick++;
			},
			Math.min(next - Date.now(), 3_600_000)
		);
		return () => clearTimeout(handle);
	});

	async function handleSend(content: string) {
		if (!roomId || isSending) return;

		isSending = true;

		try {
			const message = ownMessage(roomId, content, {
				reply_to: replyTarget?.id ?? null,
				...(timer ? { ttl: timer } : {})
			});
			const messageId = message.id;

			messages.addMessage(roomId, message);
			replyTarget = null;
			void saveRoomMessages(roomId, messages.getRoomMessages(roomId));

			// Broadcast via P2P
			broadcastChat(content, messageId);
		} finally {
			isSending = false;
		}
	}

	async function handleSendMedia(data: Uint8Array, meta: Parameters<typeof sendMediaMessage>[1]) {
		try {
			const target = replyTarget;
			await sendMediaMessage(data, meta, target?.id);
			if (replyTarget === target) replyTarget = null;
		} catch (error) {
			console.warn('[Room] media send refused:', error);
			toast.error(error instanceof Error ? error.message : 'Could not send media');
			throw error;
		}
	}

	async function copyRoomId() {
		if (!roomId) return;
		// The invite is the full URL: room id in the path, key in the fragment.
		await copyInvite();
	}

	const roomEntry = $derived($recentRooms.find((r) => r.id === roomId));
	const people = $derived(peopleLabel($connectedPeers.map((id) => $peerNames.get(id))));
	const roomLabel = $derived(
		roomEntry?.name?.trim() || ($connectedPeers.length ? people : 'Your room')
	);
	let preferTogether = $state(false);
	const together = $derived(preferTogether && $connectedPeers.length <= 1);

	let menuName = $derived($user.name);
	let waitingName = $state('');

	$effect(() => {
		if ($admission.self !== 'waiting' || (waitingName.trim() || 'Anonymous') === $user.name) return;
		const timer = setTimeout(saveWaitingName, 500);
		return () => clearTimeout(timer);
	});

	function saveWaitingName() {
		const next = waitingName.trim() || 'Anonymous';
		if (next === $user.name) return;
		user.setName(next);
		announceName();
	}
	// Writable derived: seeds from the stored room label and stays in sync with
	// it, while still accepting edits via bind:value in the menu.
	let menuRoomName = $derived(roomEntry?.name ?? '');

	function saveRoomName() {
		if (roomId) recentRooms.rename(roomId, menuRoomName);
	}

	function saveMenuName() {
		const trimmed = menuName.trim();
		if (trimmed) {
			menuName = trimmed;
			if (trimmed === $user.name) return;
			user.setName(trimmed);
			announceName();
			toast.success('Name updated!');
		} else {
			menuName = $user.name;
			toast.error('Name cannot be empty');
		}
	}

	/** Admission changes can be refused (not the host, conflicting record). */
	function admissionAction(action: Promise<void>) {
		action.catch((error) =>
			toast.error(error instanceof Error ? error.message : 'That did not go through')
		);
	}

	async function leaveRoom(burn: boolean) {
		showBurnDialog = false;
		const id = roomId;
		if (burn && id) {
			// Disconnect first so no handler persists anything mid-burn.
			const burning = ++entry;
			disconnectP2P();
			try {
				await burnRoomData(id);
			} catch (error) {
				// Stay in the room: navigating away would hide the failure
				// while data remains on the device.
				if (entry === burning && roomId === id) isLoading = false;
				console.error('[Room] burn failed:', error);
				toast.error('Burn incomplete: some data may remain on this device. Try again.');
				return;
			}
			messages.clearRoom(id);
			recentRooms.remove(id); // burned: drop the rejoin entry too
		}
		currentRoomId.clear();
		goto(resolve('/'));
	}

	function handleEdit(messageId: string, newContent: string) {
		if (!roomId) return;

		const originalContent = messages.getMessage(roomId, messageId)?.content || null;

		// Optimistic update for immediate UI feedback
		messages.updateMessage(roomId, messageId, {
			content: newContent,
			edited: true,
			edit_timestamp: Date.now(),
			original_content: originalContent
		});

		void saveRoomMessages(roomId, messages.getRoomMessages(roomId));

		// Broadcast to peers
		broadcastEdit(messageId, newContent);

		toast.success('Message edited');
	}

	function handleDelete(messageId: string) {
		if (!roomId) return;

		// Soft delete - update content (optimistic update)
		messages.updateMessage(roomId, messageId, {
			content: '[Message deleted]',
			message_type: 'Deleted'
		});

		void saveRoomMessages(roomId, messages.getRoomMessages(roomId));

		// Broadcast to peers
		broadcastDelete(messageId);

		toast.success('Message deleted');
	}

	function handleReaction(messageId: string, emoji: string) {
		if (!roomId) return;

		const message = messages.getMessage(roomId, messageId);
		if (!message) return;

		// Reactions are keyed by deviceId, the same identity peers verify
		// on our envelopes (PROTOCOL.md §3.5) — never the local user UUID.
		const deviceId = getSessionDeviceId();
		if (!deviceId) return;

		const hasReacted = (message.reactions[emoji]?.users ?? []).includes(deviceId);
		const action: 'add' | 'remove' = hasReacted ? 'remove' : 'add';
		const reactions = applyReaction(message.reactions, emoji, deviceId, action);

		// Update local message
		messages.updateMessage(roomId, messageId, { reactions });
		void saveRoomMessages(roomId, messages.getRoomMessages(roomId));

		// Broadcast to peers
		broadcastReaction(messageId, emoji, action);
	}
</script>

<svelte:head>
	<title>{unseen.count > 0 ? `(${unseen.count}) ` : ''}{roomLabel} · Mindline</title>
</svelte:head>

{#if isLoading}
	<div class="flex flex-1 items-center justify-center">
		<div class="flex flex-col items-center gap-4 text-muted-foreground">
			<Loader2 class="h-8 w-8 animate-spin motion-reduce:animate-none" />
			<p class="text-sm">Joining room...</p>
		</div>
	</div>
{:else if rejection}
	<div class="flex flex-1 flex-col items-center justify-center gap-3 p-4">
		<p role="alert" class="text-lg font-medium">{rejection}</p>
		<Button
			onclick={() => {
				if (!roomId) return;
				isLoading = true;
				rejection = '';
				void claimAndEnter(roomId);
			}}>Try again</Button
		>
		<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
	</div>
{:else if isKnocking}
	<div class="flex flex-1 items-center justify-center p-4" data-testid="knocking-state">
		<div class="flex max-w-sm flex-col items-center gap-3 text-center">
			<p class="text-lg font-medium">This room is locked</p>
			<p class="text-sm text-muted-foreground">
				Your link is missing the room key. Ask the person who invited you for the full invite link;
				it ends with <code>#k=...</code> and never reaches our servers.
			</p>
			<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
		</div>
	</div>
{:else if isBurnedHere}
	<div class="flex flex-1 items-center justify-center p-4" data-testid="burned-state">
		<div class="flex max-w-sm flex-col items-center gap-3 text-center">
			<p class="text-lg font-medium">You burned this room on this device</p>
			<p class="text-sm text-muted-foreground">
				This link still works. Opening it again joins the room fresh, and anyone still in it can
				send you its history again.
			</p>
			<div class="flex gap-2">
				<Button onclick={openBurnedAgain}>Open it again</Button>
				<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
			</div>
		</div>
	</div>
{:else if isOtherTab}
	<div class="flex flex-1 items-center justify-center p-4" data-testid="other-tab-state">
		<div class="flex max-w-sm flex-col items-center gap-3 text-center">
			<p class="text-lg font-medium">This room is open in another tab</p>
			<p class="text-sm text-muted-foreground">
				A room runs in one tab at a time so messages reach the right place.
			</p>
			<div class="flex gap-2">
				<Button onclick={useHere}>Use here</Button>
				<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
			</div>
		</div>
	</div>
{:else if $admission.self === 'waiting'}
	<div
		class="flex flex-1 items-center justify-center p-5 text-center"
		data-testid="admission-waiting"
	>
		<div class="max-w-sm space-y-4">
			<h1 class="text-2xl font-semibold tracking-tight">Waiting for approval</h1>
			<p class="text-muted-foreground">
				Keep this page open. The conversation will appear when someone lets you in.
			</p>
			<label class="block space-y-1 text-left text-sm font-medium">
				<span>Your name (optional)</span>
				<Input
					bind:value={waitingName}
					placeholder="Anonymous"
					maxlength={64}
					onblur={saveWaitingName}
					onkeydown={(e) => {
						if (e.key === 'Enter' && !e.isComposing) e.currentTarget.blur();
					}}
				/>
			</label>
			<Button variant="outline" onclick={() => leaveRoom(false)} data-testid="leave-room-btn"
				>Back to start</Button
			>
		</div>
	</div>
{:else if $admission.self === 'removed' || $admission.self === 'denied'}
	<div
		class="flex flex-1 items-center justify-center p-4"
		data-testid={$admission.self === 'removed' ? 'admission-removed' : 'admission-denied'}
	>
		<div class="flex max-w-sm flex-col items-center gap-3 text-center">
			<p class="text-lg font-medium">
				{$admission.self === 'removed'
					? 'You were removed from this room'
					: 'You were not let in this time'}
			</p>
			<p class="text-sm text-muted-foreground">
				{$admission.self === 'removed'
					? 'Messages sent from now on do not reach this device. Someone in the room can let you back in if you open the link again.'
					: 'Someone in the room chose not to let you in. You can open the link again later to ask again.'}
			</p>
			<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
		</div>
	</div>
{:else if isKeyMismatch}
	<div class="flex flex-1 items-center justify-center p-4" data-testid="key-mismatch-state">
		<div class="flex max-w-sm flex-col items-center gap-3 text-center">
			<p class="text-lg font-medium">This link doesn't match your saved room</p>
			<p class="text-sm text-muted-foreground">
				This device already has this room under a different key. Mindline did not open the link, so
				nobody holding it can read your saved messages. If you trust the link, open your saved room,
				burn it, then open the link again.
			</p>
			<div class="flex gap-2">
				<Button onclick={() => window.location.assign(window.location.pathname)}
					>Open saved room</Button
				>
				<Button variant="outline" onclick={() => goto(resolve('/'))}>Back to start</Button>
			</div>
		</div>
	</div>
{:else}
	<div class="mx-auto flex w-full max-w-3xl flex-1 flex-col overflow-hidden min-h-0">
		<!-- Room header: one row of chrome above the stream. -->
		<div class="z-10 shrink-0 border-b border-border bg-background">
			<div class="flex min-h-16 items-center gap-0 px-1 py-1 sm:gap-1 sm:px-2">
				<Button
					variant="ghost"
					size="icon"
					onclick={() => leaveRoom(false)}
					class="h-11 w-11 shrink-0 text-muted-foreground"
					aria-label="Back to start"
					data-testid="leave-room-btn"
				>
					<ChevronLeft class="h-5 w-5" />
				</Button>
				<div class="ml-1 flex min-w-0 flex-1 flex-col items-start leading-tight">
					<button
						onclick={copyRoomId}
						aria-label="Copy invite link"
						title="Tap to copy the invite link"
						class="max-w-full truncate rounded-sm text-base font-semibold tracking-tight outline-ring/50 hover:text-primary"
						data-testid="copy-room-btn"
					>
						{roomLabel}
					</button>
					<div class="flex max-w-full flex-wrap items-center gap-x-2">
						<ConnectionStatus />
						{#if timer}
							<span
								class="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
								title={`Messages disappear after ${timerLabel(timer)}`}
								data-testid="timer-badge"
							>
								<Timer class="h-3 w-3" aria-hidden="true" />
								<span class="sr-only">Messages disappear after</span>
								{timerLabel(timer)}
							</span>
						{/if}
					</div>
				</div>
				<ReadingSettings compact class="shrink-0 text-muted-foreground" />
				<Button
					variant="ghost"
					size="icon"
					onclick={shareInvite}
					class="h-11 w-11 shrink-0 text-muted-foreground"
					aria-label="Share invite link"
					data-testid="share-room-btn"
				>
					<Share2 class="h-4 w-4" />
				</Button>
				<Popover.Root>
					<Popover.Trigger
						class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-ring/50 hover:bg-accent hover:text-foreground"
						aria-label="Room menu"
						data-testid="room-menu-btn"
					>
						<EllipsisVertical class="h-4 w-4" />
					</Popover.Trigger>
					<Popover.Content
						class="max-h-[min(75dvh,42rem)] w-72 max-w-[94vw] overflow-y-auto p-4"
						side="bottom"
						align="end"
					>
						<div class="space-y-3">
							<div class="space-y-2">
								<p class="text-xs font-medium text-muted-foreground">Room {roomId?.slice(0, 8)}…</p>
								<div role="group" aria-label="Layout" class="flex rounded-lg bg-muted p-1 text-sm">
									{#each ['Conversation', 'Together'] as layout (layout)}
										<button
											class="min-h-10 flex-1 rounded-md aria-pressed:bg-background aria-pressed:font-medium aria-pressed:shadow-sm"
											aria-pressed={preferTogether === (layout === 'Together')}
											onclick={() => (preferTogether = layout === 'Together')}>{layout}</button
										>
									{/each}
								</div>
								<p class="text-xs text-muted-foreground">
									Together keeps two writing areas open. Groups use Conversation.
								</p>
							</div>
							<div class="space-y-1.5" data-testid="name-prompt">
								<label for="display-name" class="text-xs font-medium text-muted-foreground">
									Your name
								</label>
								<Input
									id="display-name"
									type="text"
									placeholder="Your name"
									aria-label="Your display name"
									maxlength={64}
									autocomplete="nickname"
									bind:value={menuName}
									onblur={saveMenuName}
									onkeydown={(e) => e.key === 'Enter' && saveMenuName()}
								/>
							</div>
							<div class="space-y-1.5">
								<label for="room-name" class="text-xs font-medium text-muted-foreground">
									Name this room <span class="font-normal">(only you see it)</span>
								</label>
								<Input
									id="room-name"
									type="text"
									placeholder="e.g. Weekend trip"
									aria-label="Room name, visible only on this device"
									bind:value={menuRoomName}
									onblur={saveRoomName}
									onkeydown={(e) => e.key === 'Enter' && saveRoomName()}
								/>
							</div>
							<div class="space-y-0.5 border-t border-border pt-2">
								<button
									onclick={copyRoomId}
									class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
								>
									<Link class="h-4 w-4 text-muted-foreground" />
									Copy invite link
								</button>
								{#if typeof Notification !== 'undefined'}
									<button
										onclick={toggleNotifications}
										aria-pressed={notifyOn}
										class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
										data-testid="notify-toggle"
									>
										{#if notifyOn}
											<BellOff class="h-4 w-4 text-muted-foreground" />
											Stop notifications
										{:else}
											<Bell class="h-4 w-4 text-muted-foreground" />
											Notify me in the background
										{/if}
									</button>
								{/if}
								<button
									onclick={toggleMode}
									class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
								>
									{#if mode.current === 'dark'}
										<Sun class="h-4 w-4 text-muted-foreground" />
										Light theme
									{:else}
										<Moon class="h-4 w-4 text-muted-foreground" />
										Dark theme
									{/if}
								</button>
								<label
									class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
								>
									<Timer class="h-4 w-4 text-muted-foreground" />
									<span class="flex-1 text-left">Disappearing messages</span>
									<select
										value={timer}
										onchange={(e) => setDisappearing(Number(e.currentTarget.value))}
										class="rounded-sm bg-transparent text-xs text-muted-foreground outline-ring/50"
										data-testid="timer-select"
									>
										{#each TIMER_CHOICES as choice (choice.ms)}
											<option value={choice.ms}>{choice.label}</option>
										{/each}
									</select>
								</label>
								{#if $admission.anchored && $admission.host}
									<button
										onclick={() => admissionAction(setRoomApproval(!$admission.approving))}
										aria-pressed={$admission.approving}
										class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
										data-testid="approval-toggle"
									>
										<DoorClosed class="h-4 w-4 text-muted-foreground" />
										<span class="flex-1 text-left">Ask before letting people in</span>
										<span class="text-xs text-muted-foreground"
											>{$admission.approving ? 'On' : 'Off'}</span
										>
									</button>
									<!-- Shown while the room is open too, so the host can always turn it off. -->
									<button
										onclick={() => admissionAction(setMembersAdmit(!$admission.membersAdmit))}
										aria-pressed={$admission.membersAdmit}
										class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
										data-testid="members-admit-toggle"
									>
										<Users class="h-4 w-4 text-muted-foreground" />
										<span class="flex-1 text-left">Members can let people in</span>
										<span class="text-xs text-muted-foreground"
											>{$admission.membersAdmit ? 'On' : 'Off'}</span
										>
									</button>
									<button
										onclick={() => admissionAction(setChains(!$admission.chains))}
										aria-pressed={$admission.chains}
										title="Each message gets its own key, forgotten once used. Requires a direct or TURN connection and the current version for everyone."
										class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-accent"
										data-testid="chains-toggle"
									>
										<KeyRound class="h-4 w-4 text-muted-foreground" />
										<span class="flex-1 text-left">New key for every message</span>
										<span class="text-xs text-muted-foreground"
											>{$admission.chains ? 'On' : 'Off'}</span
										>
									</button>
								{/if}
								<button
									onclick={() => (showBurnDialog = true)}
									class="flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm text-destructive hover:bg-destructive/10"
									data-testid="burn-room-btn"
								>
									<Flame class="h-4 w-4" />
									Burn this room…
								</button>
							</div>
						</div>
					</Popover.Content>
				</Popover.Root>
			</div>
		</div>

		<!-- Messages area -->
		<MessageList
			{together}
			messages={$currentRoomMessages}
			onEdit={handleEdit}
			onDelete={handleDelete}
			onReaction={handleReaction}
			onReply={startReply}
		/>

		<!-- Large-transfer consent prompts -->
		{#each $mediaConsent as request (request.offer.transferId)}
			<div
				class="flex items-center gap-2 border-t border-border bg-muted/40 px-4 py-2 text-sm"
				data-testid="media-consent"
			>
				<span class="min-w-0 flex-1 truncate">
					{request.offer.senderName} wants to send
					<strong>{request.offer.name}</strong>
					({request.offer.size < 1024 * 1024
						? `${Math.max(1, Math.round(request.offer.size / 1024))} KB`
						: `${Math.round(request.offer.size / 1024 / 1024)} MB`})
				</span>
				<Button size="sm" onclick={() => acceptMediaTransfer(request.offer, request.peerDeviceId)}>
					Accept
				</Button>
				<Button
					size="sm"
					variant="ghost"
					onclick={() => declineMediaTransfer(request.offer.transferId)}
				>
					Decline
				</Button>
			</div>
		{/each}

		{#if $admission.forked}
			<div
				class="border-t border-border bg-destructive/10 px-4 py-2 text-sm text-destructive"
				data-testid="admission-forked"
			>
				The host signed conflicting changes to who is in this room. Nobody new can be let in; start
				a new room to be sure who is in.
			</div>
		{/if}

		<!-- People waiting to be let in (§3.8): one tap, while they are here. -->
		{#if $admission.pending.size && !$admission.forked}
			<div
				class="max-h-[40dvh] shrink-0 overflow-y-auto border-t border-border bg-muted/40"
				aria-live="polite"
			>
				{#each [...$admission.pending] as [deviceId, waiting] (deviceId)}
					<div
						class="flex flex-wrap items-center gap-2 px-4 py-4 text-sm sm:py-5"
						data-testid="admission-request"
					>
						<!-- Names are self-chosen: show a device fingerprint, and say so when
				     the name matches someone already here. -->
						<span class="min-w-0 grow basis-56 [overflow-wrap:anywhere]">
							<strong><bdi>{waiting.name}</bdi></strong> wants to join
							<span class="block text-xs tabular-nums text-muted-foreground"
								>Device {deviceId.slice(0, 4)} {deviceId.slice(4, 8)}</span
							>
							{#if [...$peerNames.values()].some((n) => n.trim().toLowerCase() === waiting.name
										.trim()
										.toLowerCase())}
								<span class="text-xs text-destructive">(same name as someone here)</span>
							{/if}
						</span>
						<Button class="h-11" onclick={() => admissionAction(admitPeer(deviceId))}>Let in</Button
						>
						<!-- Only the host's refusal counts (§3.8); members simply leave it to others. -->
						{#if $admission.host}
							<Button
								class="h-11"
								variant="ghost"
								onclick={() => admissionAction(denyPeer(deviceId))}>Not now</Button
							>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
		<div class="shrink-0 border-t border-border" class:together>
			{#if together}
				<section
					aria-label="Their writing"
					class="min-w-0 bg-muted/30 px-4 py-2"
					data-testid="together-peer"
				>
					<h2 class="truncate text-sm font-semibold">
						{$connectedPeers.length ? people : 'Their writing'}
					</h2>
					<LiveDraft peerId={$connectedPeers[0] ?? null} />
				</section>
			{/if}
			<MessageInput
				{together}
				onSend={handleSend}
				onSendMedia={handleSendMedia}
				onTyping={broadcastTyping}
				{isSending}
				replyTo={replyTarget}
				onCancelReply={() => (replyTarget = null)}
			/>
		</div>
	</div>

	<!-- Burn confirmation: the only destructive path, so it asks first. -->
	<AlertDialog.Root bind:open={showBurnDialog}>
		<AlertDialog.Content>
			<AlertDialog.Header>
				<AlertDialog.Title>Burn this room?</AlertDialog.Title>
				<AlertDialog.Description>
					Burn erases this room's messages, media, and keys from this device and removes it from
					Recent rooms. Other people keep their copies. To come back you will need the invite link
					again.
				</AlertDialog.Description>
			</AlertDialog.Header>
			<AlertDialog.Footer>
				<AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
				<AlertDialog.Action
					onclick={() => leaveRoom(true)}
					data-testid="leave-burn-btn"
					class="bg-destructive text-destructive-foreground hover:bg-destructive/90"
				>
					Burn
				</AlertDialog.Action>
			</AlertDialog.Footer>
		</AlertDialog.Content>
	</AlertDialog.Root>
{/if}

<style>
	.together {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	@media (min-width: 44rem) {
		.together {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
