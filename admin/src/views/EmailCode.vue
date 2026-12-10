<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { AuthError, useAuth } from '../composables/useAuth';
import { emailCodeOn, loadMethods, SSO_OFF, type SsoMethods } from '../composables/ssoView';
import {
  afterSignInTarget,
  CODE_INCOMPLETE,
  CODE_OFF,
  CODE_RESENT,
  codeDigits,
  codeIsComplete,
  DoorError,
  NETWORK_FAILED,
  requestEmailCode,
} from '../composables/emailSignIn';

// "Email me a code instead" (brief 2026-12-10-forgot-password-email-code): an address in, then ONE field for the six digits. The address
// is kept here, in memory, between the two steps: never in the address bar, never stored. The server answers the same 200 for every
// address, so step two reads the same whether or not a code was really sent.

const router = useRouter();
const route = useRoute();
const { user, verifyEmailCode } = useAuth();

const methods = ref<SsoMethods>(SSO_OFF);
const methodsLoaded = ref(false);
const open = computed(() => emailCodeOn(methods.value));

type Step = 'email' | 'code';
const step = ref<Step>('email');
const email = ref('');
const code = ref('');
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
/** The last Verify was refused (or short): the field turns red. A limit or a failed resend is not the code's fault, so it does not. */
const codeRefused = ref(false);
const sending = ref(false);
const verifying = ref(false);
const resending = ref(false);
const emailInput = ref<HTMLInputElement | null>(null);
const codeInput = ref<HTMLInputElement | null>(null);

const busy = computed(() => sending.value || verifying.value || resending.value);

onMounted(async () => {
  methods.value = await loadMethods();
  methodsLoaded.value = true;
  if (open.value) {
    await nextTick();
    emailInput.value?.focus();
  }
});

function messageOf(e: unknown): string {
  return e instanceof DoorError || e instanceof AuthError ? e.message : NETWORK_FAILED;
}

async function focusCode(select = false) {
  await nextTick();
  codeInput.value?.focus();
  if (select) codeInput.value?.select();
}

/** Keeps only digits (a pasted "123 456" or "123-456" works), at most six, and writes the cleaned text back into the field. */
function onCodeInput(e: Event) {
  const el = e.target as HTMLInputElement;
  const clean = codeDigits(el.value);
  if (el.value !== clean) el.value = clean;
  code.value = clean;
  error.value = null;
  notice.value = null;
  codeRefused.value = false;
}

async function onSend() {
  error.value = null;
  notice.value = null;
  sending.value = true;
  try {
    await requestEmailCode(email.value.trim());
    code.value = '';
    step.value = 'code';
    await focusCode();
  } catch (e) {
    error.value = messageOf(e);
  } finally {
    sending.value = false;
  }
}

async function onVerify() {
  error.value = null;
  notice.value = null;
  codeRefused.value = false;
  if (!codeIsComplete(code.value)) {
    error.value = CODE_INCOMPLETE;
    codeRefused.value = true;
    await focusCode();
    return;
  }
  verifying.value = true;
  try {
    await verifyEmailCode(email.value.trim(), code.value);
    // Same as the password form: a forced password change first, else where they were going, else Today.
    router.push(afterSignInTarget(user.value, route.query.next));
  } catch (e) {
    error.value = messageOf(e);
    // A limit (429) or a lost connection is not the code's fault; anything else (a refused code, a CMS refusal) is.
    codeRefused.value = e instanceof AuthError && e.status !== 429;
    await focusCode(true);
  } finally {
    verifying.value = false;
  }
}

async function onResend() {
  error.value = null;
  notice.value = null;
  codeRefused.value = false;
  resending.value = true;
  try {
    await requestEmailCode(email.value.trim());
    code.value = '';
    notice.value = CODE_RESENT;
    await focusCode();
  } catch (e) {
    error.value = messageOf(e);
  } finally {
    resending.value = false;
  }
}

async function useDifferentEmail() {
  step.value = 'email';
  code.value = '';
  error.value = null;
  notice.value = null;
  await nextTick();
  emailInput.value?.focus();
}
</script>

<template>
  <div class="login-shell">
    <div class="login-card">
      <h1>{{ step === 'code' ? 'Enter your code' : 'Email me a code' }}</h1>

      <template v-if="methodsLoaded">
        <p v-if="!open" class="auth-lead">{{ CODE_OFF }}</p>

        <!-- Step 1: the address. -->
        <form v-else-if="step === 'email'" @submit.prevent="onSend">
          <p class="auth-lead">We'll email you a 6-digit code. It works for 10 minutes.</p>
          <div class="form-row">
            <label for="ec-email">Email</label>
            <input id="ec-email" ref="emailInput" v-model="email" type="email" autocomplete="email" required />
          </div>
          <div v-if="error" class="banner err" role="alert">{{ error }}</div>
          <div class="form-row" style="display: flex; justify-content: flex-end">
            <button type="submit" class="btn btn-primary" :disabled="sending || email.trim() === ''">
              {{ sending ? 'Sending…' : 'Send code' }}
            </button>
          </div>
        </form>

        <!-- Step 2: the six digits, one field. -->
        <form v-else novalidate @submit.prevent="onVerify">
          <p class="auth-lead">
            We've emailed a 6-digit code to <strong class="auth-email">{{ email.trim() }}</strong>, if it belongs to a Taxscan Reach user.
            It works for 10 minutes. Check your spam folder.
          </p>
          <div class="form-row">
            <label for="ec-code">6-digit code</label>
            <div class="code-wrap" :class="{ 'code-invalid': codeRefused }">
              <input
                id="ec-code"
                ref="codeInput"
                class="code-field"
                type="text"
                inputmode="numeric"
                autocomplete="one-time-code"
                pattern="[0-9]{6}"
                spellcheck="false"
                autocapitalize="none"
                autocorrect="off"
                required
                :value="code"
                :aria-invalid="codeRefused ? 'true' : undefined"
                :aria-describedby="error || notice ? 'ec-msg' : undefined"
                @input="onCodeInput"
              />
            </div>
          </div>
          <div v-if="error" id="ec-msg" class="banner err" role="alert">{{ error }}</div>
          <div v-else-if="notice" id="ec-msg" class="banner ok" role="status">{{ notice }}</div>
          <div class="form-row" style="display: flex; justify-content: flex-end">
            <button type="submit" class="btn btn-primary" :disabled="verifying || resending">
              {{ verifying ? 'Checking…' : 'Verify' }}
            </button>
          </div>
        </form>

        <div class="auth-alt">
          <template v-if="open && step === 'code'">
            <button type="button" class="link-button" :disabled="busy" @click="onResend">
              {{ resending ? 'Sending…' : 'Send a new code' }}
            </button>
            <button type="button" class="link-button" :disabled="busy" @click="useDifferentEmail">Use a different email</button>
          </template>
          <router-link to="/login">Back to sign in</router-link>
        </div>
      </template>
    </div>
  </div>
</template>
