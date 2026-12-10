<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';

/**
 * The one tooltip the three Audience charts share. It is `position: fixed` and clamped to the viewport, so it is never cut off by the
 * chart's own `overflow` box (the phone's sideways-scrolling gained / lost box in particular), and it opens at either end of a tall
 * column. Pointer and keyboard focus show the same thing. Text only: every string goes in as text, never as HTML.
 */
export type TipRow = {
  label: string;
  value: string;
  /** A colour key before the label (a swatch, or a round dot for the net). */
  color?: string;
  shape?: 'box' | 'dot';
  /** A white key: drawn with a slate outline so it shows on the white tooltip. */
  outline?: boolean;
  /** A sub-row, indented and muted. */
  indent?: boolean;
  /** A total: bold, with a hairline above. */
  total?: boolean;
};
export type Tip = { x: number; y: number; title: string; tag?: string; rows: TipRow[]; note?: string };

const props = defineProps<{ tip: Tip | null }>();
const box = ref<HTMLElement | null>(null);
const pos = ref({ left: 0, top: 0 });

async function place() {
  if (!props.tip) return;
  await nextTick();
  const el = box.value;
  if (!el) return;
  const { width, height } = el.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const { x, y } = props.tip;
  let left = x + 16;
  if (left + width > vw - 8) left = x - 16 - width;
  left = Math.min(Math.max(8, left), Math.max(8, vw - width - 8));
  let top = y - height / 2;
  top = Math.min(Math.max(8, top), Math.max(8, vh - height - 8));
  pos.value = { left, top };
}
watch(() => props.tip, place, { deep: true, immediate: true });
</script>

<template>
  <div
    v-if="tip"
    ref="box"
    class="aud-tip"
    role="tooltip"
    :style="{ left: `${pos.left}px`, top: `${pos.top}px` }"
  >
    <div class="tip-head">
      <span class="tip-title">{{ tip.title }}</span>
      <span v-if="tip.tag" class="tip-tag">{{ tip.tag }}</span>
    </div>
    <div
      v-for="(r, i) in tip.rows"
      :key="i"
      class="tip-row"
      :class="{ indent: r.indent, total: r.total }"
    >
      <span class="tip-key">
        <span v-if="r.color" class="tip-swatch" :class="[r.shape, { outlined: r.outline }]" :style="{ backgroundColor: r.color }" />
        {{ r.label }}
      </span>
      <span class="tip-val">{{ r.value }}</span>
    </div>
    <p v-if="tip.note" class="tip-note">{{ tip.note }}</p>
  </div>
</template>

<style scoped>
.aud-tip {
  position: fixed;
  z-index: 60;
  min-width: 190px;
  max-width: 280px;
  padding: 9px 11px 8px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 6px 20px rgba(11, 37, 69, 0.16);
  font-size: 12px;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.tip-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
}
.tip-title {
  font-weight: 700;
  color: var(--text);
}
.tip-tag {
  font-size: 10px;
  color: #475569;
  background: #e2e8f0;
  border-radius: 4px;
  padding: 0 5px;
  white-space: nowrap;
}
.tip-row {
  display: flex;
  justify-content: space-between;
  gap: 14px;
  padding: 1px 0;
}
.tip-row.indent {
  padding-left: 12px;
  color: #475569;
}
.tip-row.total {
  margin-top: 3px;
  padding-top: 4px;
  border-top: 1px solid var(--border);
  font-weight: 700;
}
.tip-key {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tip-val {
  font-weight: 700;
  color: var(--text);
}
.tip-row.indent .tip-val {
  font-weight: 600;
  color: #334155;
}
.tip-swatch {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  flex: none;
}
.tip-swatch.dot {
  border-radius: 50%;
}
.tip-swatch.outlined {
  box-shadow: inset 0 0 0 1px #64748b;
}
.tip-note {
  margin: 5px 0 0;
  color: var(--muted);
  font-size: 11px;
}
</style>
