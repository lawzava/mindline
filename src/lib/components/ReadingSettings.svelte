<script lang="ts">
	import { cn } from '$lib/utils';
	import ReadingSettingsPanel from './ReadingSettingsPanel.svelte';

	let { compact = false, class: className }: { compact?: boolean; class?: string } = $props();
	const panelId = $props.id();
	let trigger: HTMLButtonElement;
	let open = $state(false);

	function dismissOutside(event: Event) {
		if (!open || event.target === null) return;
		const path = event.composedPath();
		const panel = document.getElementById(panelId);
		if (!path.includes(trigger) && panel && !path.includes(panel)) open = false;
	}

	function escape(event: KeyboardEvent) {
		if (open && event.key === 'Escape') {
			event.preventDefault();
			open = false;
			trigger.focus();
		}
	}
</script>

<svelte:document onpointerdown={dismissOutside} onfocusin={dismissOutside} onkeydown={escape} />

<button
	type="button"
	bind:this={trigger}
	aria-expanded={open}
	aria-controls={open ? panelId : undefined}
	onclick={() => (open = !open)}
	aria-haspopup="dialog"
	title="Reading settings"
	data-testid="reading-settings-btn"
	class={cn(
		'inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-muted-foreground outline-ring/50 hover:bg-accent hover:text-foreground',
		compact && 'h-11 w-11 px-0',
		className
	)}
>
	<span class="text-[0.9375rem] font-semibold leading-none tracking-tight" aria-hidden="true"
		>Aa</span
	>
	<span class={compact ? 'sr-only' : ''}>Reading</span>
</button>
{#if open}
	<ReadingSettingsPanel id={panelId} {compact} />
{/if}
