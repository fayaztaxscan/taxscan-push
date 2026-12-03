<script setup lang="ts">
/**
 * The y-axis labels of a chart whose box scrolls sideways on a phone. They stay pinned at the left edge while the columns slide under
 * them, so a scrolled chart never loses its scale. Sits at the top-left of the plot (negative bottom margin pulls the plot back up
 * under it) and paints a surface-coloured backing so the bars slide cleanly beneath.
 */
defineProps<{ ticks: { y: number; label: string }[]; width: number; height: number }>();
</script>

<template>
  <svg class="stick" :width="width" :height="height" :style="{ marginBottom: `${-height}px` }" aria-hidden="true">
    <rect :width="width" :height="height" fill="#fff" />
    <text v-for="(t, i) in ticks" :key="i" :x="width - 8" :y="t.y + 4" text-anchor="end" class="ax">{{ t.label }}</text>
  </svg>
</template>

<style scoped>
.stick {
  position: sticky;
  left: 0;
  z-index: 2;
  display: block;
  font-variant-numeric: tabular-nums;
}
.ax {
  font-size: 11px;
  fill: #64748b;
}
</style>
