<script lang="ts">
	import { Button } from '$lib/components/ui/button';
	import type { Snippet } from 'svelte';

	let {
		title,
		children,
		label,
		testId,
		destructive = false,
		confirm
	}: {
		title: string;
		children: Snippet;
		label: string;
		testId: string;
		destructive?: boolean;
		confirm: () => void;
	} = $props();
	const id = $props.id();
	let dialog: HTMLDialogElement;

	export function show() {
		dialog.showModal();
	}
</script>

<dialog
	bind:this={dialog}
	role="alertdialog"
	aria-labelledby={`${id}-title`}
	aria-describedby={`${id}-description`}
	class="m-auto w-full max-w-[calc(100%-2rem)] rounded-lg border bg-background p-6 text-foreground shadow-lg backdrop:bg-black/50 sm:max-w-lg"
>
	<h2 id={`${id}-title`} class="text-lg font-semibold">{title}</h2>
	<p id={`${id}-description`} class="mt-2 text-sm text-muted-foreground">{@render children()}</p>
	<div class="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
		<Button variant="outline" onclick={() => dialog.close()}>Cancel</Button>
		<Button
			variant={destructive ? 'destructive' : 'default'}
			data-testid={testId}
			onclick={() => {
				// Close first but keep the user activation for the passkey prompt.
				dialog.close();
				confirm();
			}}>{label}</Button
		>
	</div>
</dialog>
