<script lang="ts">
	import { reading, type TextSize } from '$lib/stores/reading';
	import { prefersReducedMotion } from 'svelte/motion';
	import { cn } from '$lib/utils';

	let { id, compact }: { id: string; compact: boolean } = $props();

	const sizes: { value: TextSize; label: string }[] = [
		{ value: 'default', label: 'Default' },
		{ value: 'large', label: 'Large' },
		{ value: 'xlarge', label: 'Extra large' }
	];

	// Reduced motion already stills every draft animation (app.css), so the
	// steady toggle shows as on and locked rather than as a lie.
	const motionLocked = $derived(prefersReducedMotion.current);
	const uid = $props.id();

	function focusSelection(panel: HTMLElement) {
		panel.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus();
	}
</script>

<!-- A row is one label (whole row is the hit target); the hint is its
     description, not part of its name. -->
{#snippet toggle(
	key: string,
	label: string,
	hint: string,
	checked: boolean,
	onToggle: (on: boolean) => void,
	disabled = false
)}
	<label
		class={cn(
			'flex items-start gap-3 rounded-md px-2 py-2',
			disabled ? 'cursor-default' : 'cursor-pointer hover:bg-accent'
		)}
	>
		<span class="flex min-w-0 flex-1 flex-col gap-0.5">
			<span class="text-sm">{label}</span>
			<span id={`${uid}-${key}`} class="text-xs text-muted-foreground" aria-hidden="true"
				>{hint}</span
			>
		</span>
		<input
			type="checkbox"
			{checked}
			{disabled}
			onchange={(e) => onToggle(e.currentTarget.checked)}
			aria-describedby={`${uid}-${key}`}
			class="mt-0.5 size-4 shrink-0 accent-foreground"
			data-testid={`reading-${key}`}
		/>
	</label>
{/snippet}

<div
	{id}
	use:focusSelection
	role="dialog"
	aria-label="Reading settings"
	class="fixed inset-auto z-50 m-0 w-72 max-w-[calc(100%-1rem)] overflow-y-auto rounded-md border bg-popover p-3 text-popover-foreground shadow-md"
	style:top={compact ? '4rem' : '3.5rem'}
	style:right={compact ? 'max(.5rem, 50% - 18rem)' : 'max(.5rem, 50% - 24rem)'}
	style:max-height="calc(100dvh - 4.5rem)"
	data-testid="reading-settings"
>
	<div class="space-y-3">
		<fieldset class="space-y-1.5">
			<legend class="mb-1.5 text-xs font-medium text-muted-foreground">Text size</legend>
			<div class="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
				{#each sizes as size (size.value)}
					<label
						class="flex min-h-9 cursor-pointer items-center justify-center rounded-md px-1 text-center text-sm leading-tight text-muted-foreground has-[:checked]:bg-background has-[:checked]:font-medium has-[:checked]:text-foreground has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50"
					>
						<input
							type="radio"
							name={`${uid}-size`}
							value={size.value}
							checked={$reading.textSize === size.value}
							onchange={() => reading.change({ textSize: size.value })}
							class="sr-only"
							data-testid={`reading-size-${size.value}`}
						/>
						{size.label}
					</label>
				{/each}
			</div>
		</fieldset>

		<div class="space-y-0.5 border-t border-border pt-2">
			{@render toggle(
				'contrast',
				'High contrast',
				'Stronger text in both themes.',
				$reading.highContrast,
				(on) => reading.change({ highContrast: on })
			)}
			{@render toggle(
				'steady',
				'Show drafts steadily',
				motionLocked
					? 'On, because your device reduces motion.'
					: 'Forming text never pulses or dims.',
				motionLocked || $reading.steadyDrafts,
				(on) => reading.change({ steadyDrafts: on }),
				motionLocked
			)}
			{@render toggle(
				'aloud',
				'Read drafts aloud',
				"Screen readers speak the other person's words as they form, a phrase at a time.",
				$reading.readDraftsAloud,
				(on) => reading.change({ readDraftsAloud: on })
			)}
		</div>
	</div>
</div>
