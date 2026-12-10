<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuth, AuthError } from '../composables/useAuth';
import { emailCodeOn, forgotPasswordOn, loadMethods, ssoErrorSentence, ssoStartUrl, SSO_OFF, type SsoMethods } from '../composables/ssoView';
import PasswordInput from '../components/PasswordInput.vue';

const email = ref('');
const password = ref('');
const error = ref<string | null>(null);
const submitting = ref(false);
const emailInput = ref<HTMLInputElement | null>(null);
const pwField = ref<InstanceType<typeof PasswordInput> | null>(null);

const router = useRouter();
const route = useRoute();
const { login, user } = useAuth();

// Which doors are open (GET /api/auth/methods). The card shows its heading only until this answers (a moment), so a screen that
// is about to lose its password form (sso_only) never flashes it. Any failure reads as "off": today's screen exactly.
const methods = ref<SsoMethods>(SSO_OFF);
const methodsLoaded = ref(false);
const ssoError = ref<string | null>(null);
const showSso = computed(() => methods.value.mode !== 'off');
const showForm = computed(() => methods.value.mode !== 'sso_only');
// The two e-mail doors (brief 2026-12-10-forgot-password-email-code): a link shows only for a door that is on, and never without the
// password form (sso_only closes them, as it closes the form). `next` rides along so a code sign-in lands where this one would.
const showForgot = computed(() => showForm.value && forgotPasswordOn(methods.value));
const showCode = computed(() => showForm.value && emailCodeOn(methods.value));
const nextQuery = computed(() => (route.query.next ? { next: route.query.next as string } : {}));

// Set by useApi when a 401 bounced the user here mid-session, so we explain
// why they're back at the login screen rather than showing nothing.
const sessionExpired = computed(() => route.query.reason === 'expired' && !error.value);

onMounted(async () => {
  methods.value = await loadMethods();
  // A refused CMS sign-in comes back as ?sso_error=<code>; the sentence for the code is the server's. Read it once, then take it
  // off the address so a refresh does not repeat it.
  // (Coming back from the CMS after a log out, the address also carries the CMS's own `state`: the login page has no use for it.)
  const hadCode = route.query.sso_error !== undefined || route.query.state !== undefined;
  ssoError.value = ssoErrorSentence(methods.value, route.query.sso_error);
  methodsLoaded.value = true;
  if (hadCode) {
    const rest = { ...route.query };
    delete rest.sso_error;
    delete rest.state;
    router.replace({ query: rest });
  }
  // Today's autofocus, kept where the form is the first thing on the card (with the CMS button first, a phone keyboard would cover it).
  if (methods.value.mode === 'off') {
    await nextTick();
    emailInput.value?.focus();
  }
});

async function onSubmit() {
  error.value = null;
  submitting.value = true;
  try {
    await login(email.value, password.value);
    // A password that was being shown goes back to hidden before the page changes.
    pwField.value?.hide();
    // First-login funnel — if the admin reset this user's password and
    // hasn't changed it yet, force the change before letting them roam.
    if (user.value?.passwordResetRequired) {
      router.push('/change-password');
      return;
    }
    const next = (route.query.next as string) || '/today';
    router.push(next);
  } catch (e) {
    if (e instanceof AuthError) {
      error.value = e.message;
    } else {
      error.value = 'Sign in failed. Please try again.';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login-shell">
    <div class="login-card">
      <h1>Taxscan Reach admin</h1>

      <template v-if="methodsLoaded">
        <!-- Sign in with Taxscan CMS: first when it is on (both / sso_only), absent when it is off. -->
        <div v-if="showSso" class="sso-door">
          <div v-if="ssoError" class="banner err" role="alert">{{ ssoError }}</div>
          <div v-if="sessionExpired" class="banner err">
            Your session expired — please sign in again.
          </div>
          <a class="btn btn-primary sso-btn" :href="ssoStartUrl('login')">Sign in with Taxscan CMS</a>
          <p v-if="showForm" class="muted sso-caption">Use your CMS email, password and six-digit code.</p>
          <p v-else class="muted sso-caption">Password sign-in is turned off here.</p>
        </div>

        <div v-if="showSso && showForm" class="sso-or"><span>or sign in with your password</span></div>

        <form v-if="showForm" @submit.prevent="onSubmit">
          <div class="form-row">
            <label for="email">Email</label>
            <input
              id="email"
              ref="emailInput"
              v-model="email"
              type="email"
              autocomplete="email"
              required
            />
          </div>
          <div class="form-row">
            <label for="pw">Password</label>
            <PasswordInput
              id="pw"
              ref="pwField"
              v-model="password"
              autocomplete="current-password"
              required
            />
          </div>
          <div v-if="sessionExpired && !showSso" class="banner err">
            Your session expired — please sign in again.
          </div>
          <div v-if="error" class="banner err">{{ error }}</div>
          <div class="form-row" style="display: flex; justify-content: flex-end">
            <button type="submit" class="btn btn-primary" :disabled="submitting">
              {{ submitting ? 'Signing in…' : 'Sign in' }}
            </button>
          </div>
        </form>

        <div v-if="showForgot || showCode" class="auth-alt">
          <router-link v-if="showForgot" to="/forgot-password">Forgot password?</router-link>
          <router-link v-if="showCode" :to="{ path: '/email-code', query: nextQuery }">Email me a code instead</router-link>
        </div>
      </template>
    </div>
  </div>
</template>
