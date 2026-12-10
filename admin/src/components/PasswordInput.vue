<script setup lang="ts">
/**
 * The ONE password field of the admin (brief 2026-12-10-forgot-password-email-code, Follow-up 1): an input with a "Show password" eye
 * inside its right edge. Every password field in the SPA is this component (a source-scan test fails on a raw type="password"
 * anywhere else), so a future field cannot skip the toggle.
 *
 *  - v-model is the text. Everything else (id, autocomplete, required, autofocus, name, placeholder, aria-*, listeners) goes to the
 *    <input>, so `autocomplete="current-password" | "new-password"` reaches the browser and password managers keep working.
 *  - The toggle changes the input's `type` and nothing else. The visible/hidden state lives only in this component: it is not stored
 *    anywhere, it is gone when the component or the page is left, and the parent can call `hide()` after a successful submit.
 *  - The button is type="button" (it never submits the form), reachable with Tab, toggled by Space/Enter (a native button), 44x44 on
 *    phones. A mouse or finger press does not take focus from the input, so typing continues where it was; the caret and any
 *    selection are put back after the type flips (some browsers move them).
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { clampCaret, inputTypeFor, readCaret, sameCaret, toggleLabel } from '../composables/passwordToggle';

defineOptions({ inheritAttrs: false });
defineProps<{ modelValue: string }>();
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>();

const shown = ref(false);
const input = ref<HTMLInputElement | null>(null);
/** Was the text field the focused element when the press on the eye began? (A tap must not lose the keyboard on a phone.) */
let inputHadFocusOnPress = false;

function onInput(e: Event): void {
  emit('update:modelValue', (e.target as HTMLInputElement).value);
}

function notePress(): void {
  inputHadFocusOnPress = !!input.value && document.activeElement === input.value;
}

async function toggle(): Promise<void> {
  const el = input.value;
  const refocus = inputHadFocusOnPress;
  inputHadFocusOnPress = false;
  const before = el ? readCaret(el) : null;
  shown.value = !shown.value;
  await nextTick();
  if (!before) return;
  // Chrome resets the selection to the start when the type changes, but only once the field is laid out again: reading or setting it
  // before that finds the old value and does nothing. Forcing the layout first makes the restore stick. Setting a selection that is
  // already right is a no-op.
  const restore = (): void => {
    const now = input.value;
    if (!now) return;
    const want = clampCaret(before, now.value.length);
    if (!sameCaret(readCaret(now), want)) now.setSelectionRange(want.start, want.end, want.direction);
  };
  const now = input.value;
  if (!now) return;
  void now.offsetWidth;
  if (refocus) now.focus({ preventScroll: true });
  restore();
}

/** Back to hidden: called by a parent after a successful submit, and when the page is left (also from the back-forward cache). */
function hide(): void {
  shown.value = false;
}

onMounted(() => window.addEventListener('pagehide', hide));
onBeforeUnmount(() => window.removeEventListener('pagehide', hide));

defineExpose({ hide, focus: () => input.value?.focus() });
</script>

<template>
  <div class="pw-field" :class="{ 'pw-shown': shown }">
    <!-- spellcheck / autocapitalize / autocorrect are fixed, not toggled: a shown password must not be "corrected" or underlined. -->
    <input
      ref="input"
      v-bind="$attrs"
      :type="inputTypeFor(shown)"
      :value="modelValue"
      spellcheck="false"
      autocapitalize="none"
      autocorrect="off"
      @input="onInput"
    />
    <button
      type="button"
      class="pw-toggle"
      :aria-label="toggleLabel(shown)"
      :aria-pressed="shown"
      @pointerdown="notePress"
      @mousedown.prevent
      @click="toggle"
    >
      <svg
        class="pw-icon"
        viewBox="0 0 24 24"
        width="20"
        height="20"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z" />
        <circle cx="12" cy="12" r="3" />
        <path v-if="shown" d="M4 4l16 16" />
      </svg>
    </button>
  </div>
</template>
