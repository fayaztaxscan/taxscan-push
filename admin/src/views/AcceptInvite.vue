<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuth, AuthError } from '../composables/useAuth';
import { loadMethods, ssoInviteUrl, SSO_OFF, type SsoMethods } from '../composables/ssoView';
import PasswordInput from '../components/PasswordInput.vue';

const router = useRouter();
const route = useRoute();
const { fetchInvite, acceptInvite } = useAuth();

const token = computed(() => (route.query.token as string) || '');

const loading = ref(true);
const loadError = ref<string | null>(null);
const invite = ref<{ email: string; role: 'ADMIN' | 'PUBLISHER' } | null>(null);

// Which doors are open (GET /api/auth/methods); any failure reads as "off": today's screen exactly.
const methods = ref<SsoMethods>(SSO_OFF);
const showSso = computed(() => methods.value.mode !== 'off');
const showForm = computed(() => methods.value.mode !== 'sso_only');

const password = ref('');
const confirm = ref('');
const error = ref<string | null>(null);
const submitting = ref(false);
const pwField = ref<InstanceType<typeof PasswordInput> | null>(null);
const confField = ref<InstanceType<typeof PasswordInput> | null>(null);

const canSubmit = computed(
  () => password.value.length > 0 && password.value === confirm.value && !submitting.value,
);

onMounted(async () => {
  if (!token.value) {
    loadError.value = 'This invitation link is missing its token.';
    loading.value = false;
    return;
  }
  try {
    // Both reads are public; the methods never throw, so a failure there only means "off".
    const [inv, found] = await Promise.all([fetchInvite(token.value), loadMethods()]);
    invite.value = inv;
    methods.value = found;
  } catch (e) {
    loadError.value = e instanceof AuthError ? e.message : 'Could not load this invitation.';
  } finally {
    loading.value = false;
  }
});

async function onSubmit() {
  error.value = null;
  if (password.value !== confirm.value) {
    error.value = 'Passwords do not match';
    return;
  }
  submitting.value = true;
  try {
    await acceptInvite(token.value, password.value);
    // A password that was being shown goes back to hidden before the page changes.
    pwField.value?.hide();
    confField.value?.hide();
    router.push('/today');
  } catch (e) {
    error.value = e instanceof AuthError ? e.message : 'Could not accept the invitation.';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login-shell">
    <div class="login-card">
      <h1>Accept your invitation</h1>

      <p v-if="loading" class="muted">Loading invitation…</p>

      <div v-else-if="loadError" class="banner err">{{ loadError }}</div>

      <div v-else>
        <p class="muted">
          You're joining <strong>Taxscan Reach</strong> as
          <strong>{{ invite?.role === 'ADMIN' ? 'an administrator' : 'a publisher' }}</strong
          ><span v-if="invite"> ({{ invite.email }})</span>.<template v-if="!showSso">
            Choose a password to activate your account.</template
          >
        </p>

        <!-- Accept with Taxscan CMS: first when it is on, absent when it is off. -->
        <div v-if="showSso" class="sso-door">
          <a class="btn btn-primary sso-btn" :href="ssoInviteUrl(token)">Accept with Taxscan CMS</a>
          <p class="muted sso-caption">
            It must be the CMS account that uses the email address this invitation was sent to.
          </p>
        </div>

        <div v-if="showSso && showForm" class="sso-or"><span>or choose a password</span></div>

        <form v-if="showForm" @submit.prevent="onSubmit">
          <p class="muted" style="font-size: 12px">
            At least 12 characters. Must include a lowercase letter, an uppercase letter, and a
            digit.
          </p>

          <div class="form-row">
            <label for="ai-pw">Password</label>
            <PasswordInput
              id="ai-pw"
              ref="pwField"
              v-model="password"
              autocomplete="new-password"
              required
              :autofocus="!showSso"
            />
          </div>
          <div class="form-row">
            <label for="ai-conf">Confirm password</label>
            <PasswordInput
              id="ai-conf"
              ref="confField"
              v-model="confirm"
              autocomplete="new-password"
              required
            />
          </div>

          <div v-if="error" class="banner err">{{ error }}</div>

          <div class="form-row" style="display: flex; justify-content: flex-end">
            <button type="submit" class="btn btn-primary" :disabled="!canSubmit">
              {{ submitting ? 'Activating…' : 'Activate account' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>
