<script lang="ts">
	import { prefersReducedMotion } from 'svelte/motion';
	import { Pause, Play, StepForward } from 'lucide-svelte';

	const edits = [
		['Meet at six?', 'I can do…'],
		['Meet at seven?', 'I can do…'],
		['Meet at seven?', 'Seven works!'],
		['Meet at ', 'I can']
	];
	let index = $state(0);
	let lines = $state([...edits[0]]);
	let paused = $state(false);

	function step() {
		paused = true;
		index = (index + 1) % (edits.length - 1);
		lines = [...edits[index]];
	}

	// Erase to the shared prefix, then type the replacement.
	$effect(() => {
		if (paused || prefersReducedMotion.current) return;
		const target = edits[index];
		const i = lines.findIndex((text, i) => text !== target[i]);
		const timer = setTimeout(
			() => {
				if (i < 0) {
					index = (index + 1) % edits.length;
					return;
				}
				const text = lines[i];
				lines[i] = target[i].startsWith(text)
					? target[i].slice(0, text.length + 1)
					: text.slice(0, -1);
			},
			i < 0 ? 1600 : 90
		);
		return () => clearTimeout(timer);
	});
</script>

<section aria-label="Live typing demo" class="space-y-2">
	<div class="flex items-center justify-between text-xs font-medium text-muted-foreground">
		<span class="flex items-center gap-2"
			><span class="size-1.5 rounded-full bg-draft"></span>Live typing demo</span
		>
		<div class="flex">
			{#if !prefersReducedMotion.current}
				<button
					class="grid size-10 place-items-center rounded-full hover:bg-muted"
					aria-label={paused ? 'Play demo' : 'Pause demo'}
					onclick={() => (paused = !paused)}
				>
					{#if paused}<Play class="size-4" />{:else}<Pause class="size-4" />{/if}
				</button>
			{/if}
			<button class="flex h-10 items-center gap-1 rounded-md px-2 hover:bg-muted" onclick={step}
				>Next edit <StepForward class="size-4" /></button
			>
		</div>
	</div>
	<div class="grid grid-cols-2 divide-x divide-border border-y border-border py-5">
		{#each ['Mia', 'Theo'] as name, i (name)}
			<div class="min-w-0 space-y-2 last:pl-4 sm:last:pl-6">
				<p class="text-sm font-medium">{name}</p>
				<p
					class="min-h-[2.9em] pr-1 text-lg leading-[1.45] text-draft [overflow-wrap:anywhere] sm:text-xl"
				>
					{lines[i]}<span class="ml-px border-l-2 border-draft" aria-hidden="true"></span>
				</p>
			</div>
		{/each}
	</div>
</section>
