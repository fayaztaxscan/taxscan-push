<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { forgotPasswordOn, loadMethods, SSO_OFF, type SsoMethods } from '../composables/ssoView';
import { DoorError, FORGOT_OFF, FORGOT_SENT, NETWORK_FAILED, requestResetLink } from '../composables/emailSignIn';

// "Forgot password?" (brief 2026-12-10-forgot-password-email-code): an address in, one calm sentence out. The page never says whether
// the address belongs to anyone: the server answers the same 200 for everyone, and the sentence is worded "If that address belongs…".

// Which doors are open (GET /api/auth/methods); any failure reads as "off", and then the page says it is not available here.
const methods = ref<SsoMethods>(SSO_OFF);
const methodsLoaded = ref(false);
const open = computed(() => forgotPasswordOn(methods.value));

const email = ref('');
const sending = ref(false);
const sent = ref(false);
const error = ref<string | null>(null);
const emailInput = ref<HTMLInputElement | null>(null);

onMounted(async () => {
  methods.value = await loadMethods();
  methodsLoaded.value = true;
  if (open.value) {
    await nextTick();
    emailInput.value?.focus();
  }
});

async function onSubmit() {
  error.value = null;
  sending.value = true;
  try {
    await requestResetLink(email.value.trim());
    sent.value = true;
  } catch (e) {
    error.value = e instanceof DoorError ? e.message : NETWORK_FAILED;
  } finally {
    sending.value = false;
  }
}

async function another() {
  sent.value = false;
  error.value = null;
  await nextTick();
  emailInput.value?.focus();
}
</script>

<template>
  <div class="login-shell">
    <div class="login-card">
      <h1>Forgot your password?</h1>

      <template v-if="methodsLoaded">
        <p v-if="!open" class="auth-lead">{{ FORGOT_OFF }}</p>

        <template v-else-if="sent">
          <div class="banner ok" role="status">{{ FORGOT_SENT }}</div>
        </template>

        <form v-else @submit.prevent="onSubmit">
          <p class="auth-lead">Enter your email and we'll send you a link to choose a new password.</p>
          <div class="form-row">
            <label for="fp-email">Email</label>
            <input
              id="fp-email"
              ref="emailInput"
              v-model="email"
              type="email"
              autocomplete="email"
              required
            />
          </div>
          <div v-if="error" class="banner err" role="alert">{{ error }}</div>
          <div class="form-row" style="display: flex; justify-content: flex-end">
            <button type="submit" class="btn btn-primary" :disabled="sending || email.trim() === ''">
              {{ sending ? 'Sending…' : 'Send reset link' }}
            </button>
          </div>
        </form>

        <div class="auth-alt">
          <button v-if="open && sent" type="button" class="link-button" @click="another">Use a different email</button>
          <router-link to="/login">Back to sign in</router-link>
        </div>
      </template>
    </div>
  </div>
</template>
