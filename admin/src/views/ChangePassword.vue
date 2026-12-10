<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth, AuthError } from '../composables/useAuth';
import PasswordInput from '../components/PasswordInput.vue';

const router = useRouter();
const { user, changePassword } = useAuth();

const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const error = ref<string | null>(null);
const submitting = ref(false);
const done = ref(false);
// The three fields, so a successful change can put every shown password back to hidden before the redirect.
const curField = ref<InstanceType<typeof PasswordInput> | null>(null);
const newField = ref<InstanceType<typeof PasswordInput> | null>(null);
const confField = ref<InstanceType<typeof PasswordInput> | null>(null);

const isForced = computed(() => !!user.value?.passwordResetRequired);
const canSubmit = computed(
  () =>
    currentPassword.value.length > 0 &&
    newPassword.value.length > 0 &&
    newPassword.value === confirmPassword.value,
);

async function onSubmit() {
  error.value = null;
  if (newPassword.value !== confirmPassword.value) {
    error.value = 'New passwords do not match';
    return;
  }
  submitting.value = true;
  try {
    await changePassword(currentPassword.value, newPassword.value);
    done.value = true;
    for (const f of [curField, newField, confField]) f.value?.hide();
    // Auto-route into Today after a brief success message so the
    // forced-flow doesn't leave the user staring at this page.
    setTimeout(() => router.push('/today'), 800);
  } catch (e) {
    if (e instanceof AuthError) {
      error.value = e.message;
    } else {
      error.value = 'Password change failed. Please try again.';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <main class="page">
    <div class="card" style="max-width: 480px; margin: 60px auto">
      <h1 class="section-title">
        {{ isForced ? 'Change your temporary password' : 'Change password' }}
      </h1>
      <p v-if="isForced" class="muted">
        An admin reset your password and you need to choose a new one before continuing.
      </p>
      <p class="muted" style="font-size: 12px">
        At least 12 characters. Must include a lowercase letter, an uppercase letter,
        and a digit.
      </p>

      <form @submit.prevent="onSubmit">
        <div class="form-row">
          <label for="cur">Current password</label>
          <PasswordInput
            id="cur"
            ref="curField"
            v-model="currentPassword"
            autocomplete="current-password"
            required
            autofocus
          />
        </div>
        <div class="form-row">
          <label for="new">New password</label>
          <PasswordInput
            id="new"
            ref="newField"
            v-model="newPassword"
            autocomplete="new-password"
            required
          />
        </div>
        <div class="form-row">
          <label for="conf">Confirm new password</label>
          <PasswordInput
            id="conf"
            ref="confField"
            v-model="confirmPassword"
            autocomplete="new-password"
            required
          />
        </div>

        <div v-if="error" class="banner err">{{ error }}</div>
        <div v-if="done" class="banner ok">
          Password changed. Redirecting…
        </div>

        <div class="form-row" style="display: flex; justify-content: flex-end">
          <button
            type="submit"
            class="btn btn-primary"
            :disabled="!canSubmit || submitting || done"
          >
            {{ submitting ? 'Updating…' : 'Update password' }}
          </button>
        </div>
      </form>
    </div>
  </main>
</template>
