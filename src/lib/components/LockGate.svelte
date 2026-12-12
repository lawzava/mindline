<script lang="ts">
	import { Lock } from 'lucide-svelte';
	import { Button } from '$lib/components/ui/button';
	import DeviceLockConfirm from './DeviceLockConfirm.svelte';
	import { removeAllRoomsAndLock, unlockWithPasskey } from '$lib/stores/lock';

	// Shown instead of the app while this device is locked (PROTOCOL.md §4).
	let busy = $state(false);
	let error = $state<string | null>(null);
	let confirmation: DeviceLockConfirm;

	async function unlockNow() {
		busy = true;
		error = null;
		try {
			if (!(await unlockWithPasskey())) error = 'That passkey is not the one that locked Mindline.';
		} catch (e) {
			error = e instanceof Error ? e.message : 'The passkey was not used.';
		} finally {
			busy = false;
		}
	}

	async function forget() {
		busy = true;
		try {
			await removeAllRoomsAndLock();
		} catch {
			error = 'Some rooms could not be removed. Try again.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="flex flex-1 items-center justify-center p-6" data-testid="lock-gate">
	<div class="flex max-w-xs flex-col items-center gap-4 text-center">
		<span class="grid h-12 w-12 place-items-center rounded-full bg-muted" aria-hidden="true">
			<Lock class="h-5 w-5 text-muted-foreground" />
		</span>
		<h1 class="text-lg font-semibold">Mindline is locked</h1>
		<p class="text-sm text-muted-foreground">Use your passkey to open your rooms on this device.</p>
		<Button onclick={unlockNow} disabled={busy} class="h-11 px-6" data-testid="unlock-btn">
			Unlock
		</Button>
		{#if error}
			<p class="text-sm text-destructive" role="alert" data-testid="unlock-error">{error}</p>
		{/if}
		<button
			onclick={() => confirmation.show()}
			class="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
		>
			Lost the passkey?
		</button>
	</div>
</div>

<DeviceLockConfirm
	bind:this={confirmation}
	title="Remove every room from this device?"
	label="Remove rooms"
	testId="forget-lock-btn"
	destructive
	confirm={forget}
>
	Without the passkey, the rooms saved here cannot be opened. Removing them deletes their messages,
	media, and keys from this device and turns the lock off. Other people keep their copies, and you
	can rejoin any room with its invite link.
</DeviceLockConfirm>
