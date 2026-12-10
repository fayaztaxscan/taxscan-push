<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { AuthError, useAuth } from '../composables/useAuth';
import { firstQuery } from '../composables/ssoView';
import {
  checkResetLink,
  DoorError,
  isDeadLinkStatus,
  linkProblem,
  type LinkStatus,
} from '../composables/emailSignIn';
import PasswordInput from '../components/PasswordInput.vue';

// "Forgot password?" — the page the emailed link opens (brief 2026-12-10-forgot-password-email-code). It asks the server whether the link
// is still good BEFORE showing a form, so nobody types a new password into a dead link. A good password signs the person in (the server
// opens a fresh session and has ended every old one) and lands on Today.

const route = useRoute();
const router = useRouter();
const { resetPassword } = useAuth();

const token = computed(() => firstQuery(route.query.token) ?? '');

type Phase = 'checking' | 'form' | 'problem';
const phase = ref<Phase>('checking');
const problem = ref<string | null>(null);
/** The link is fine as far as we know but the check could not be made (a limit, no connection): offer a retry. */
const canRetry = ref(false);
/** The door is off here: there is no point offering to ask for a new link. */
const doorOff = ref(false);

const password = ref('');
const confirm = ref('');
const error = ref<string | null>(null);
const submitting = ref(false);
const pwField = ref<InstanceType<typeof PasswordInput> | null>(null);
const confField = ref<InstanceType<typeof PasswordInput> | null>(null);

const canSubmit = computed(() => password.value.length > 0 && confirm.value.length > 0 && !submitting.value);

async function check() {
  phase.value = 'checking';
  problem.value = null;
  canRetry.value = false;
  if (!token.value) {
    problem.value = linkProblem('missing');
    phase.value = 'problem';
    return;
  }
  try {
    const status: LinkStatus = await checkResetLink(token.value);
    const text = linkProblem(status);
    doorOff.value = status === 'unavailable';
    if (text) {
      problem.value = text;
      phase.value = 'problem';
    } else {
      phase.value = 'form';
    }
  } catch (e) {
    problem.value = e instanceof DoorError ? e.message : 'Could not check this link. Please try again.';
    canRetry.value = true;
    phase.value = 'problem';
  }
}

onMounted(check);

async function onSubmit() {
  error.value = null;
  if (password.value !== confirm.value) {
    error.value = 'Passwords do not match';
    return;
  }
  submitting.value = true;
  try {
    await resetPassword(token.value, password.value);
    // Whatever was shown goes back to hidden before the page changes.
    pwField.value?.hide();
    confField.value?.hide();
    router.push('/today');
  } catch (e) {
    const status = e instanceof AuthError ? e.status : 0;
    const message = e instanceof AuthError ? e.message : 'Could not set the new password. Please try again.';
    if (isDeadLinkStatus(status)) {
      // The link was used or expired while this page was open: the form has nothing left to do.
      problem.value = message;
      phase.value = 'problem';
    } else {
      error.value = message;
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login-shell">
    <div class="login-card">
      <h1>{{ phase === 'problem' ? "This link can't be used" : 'Choose a new password' }}</h1>

      <p v-if="phase === 'checking'" class="muted">Checking your link…</p>

      <template v-else-if="phase === 'problem'">
        <div class="banner err" role="alert">{{ problem }}</div>
        <div class="auth-alt">
          <button v-if="canRetry" type="button" class="link-button" @click="check">Try again</button>
          <router-link v-if="!doorOff" to="/forgot-password">Ask for a new link</router-link>
          <router-link to="/login">Back to sign in</router-link>
        </div>
      </template>

      <form v-else @submit.prevent="onSubmit">
        <p class="auth-lead">
          At least 12 characters. Must include a lowercase letter, an uppercase letter, and a digit.
        </p>
        <div class="form-row">
          <label for="rp-pw">New password</label>
          <PasswordInput
            id="rp-pw"
            ref="pwField"
            v-model="password"
            autocomplete="new-password"
            required
            autofocus
          />
        </div>
        <div class="form-row">
          <label for="rp-conf">Confirm new password</label>
          <PasswordInput
            id="rp-conf"
            ref="confField"
            v-model="confirm"
            autocomplete="new-password"
            required
          />
        </div>

        <div v-if="error" class="banner err" role="alert">{{ error }}</div>

        <div class="form-row" style="display: flex; justify-content: flex-end">
          <button type="submit" class="btn btn-primary" :disabled="!canSubmit">
            {{ submitting ? 'Saving…' : 'Set new password' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>
