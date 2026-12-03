<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuth } from '../composables/useAuth';
import { firstQuery, loadMethods, ssoErrorSentence, ssoStartUrl, SSO_OFF, type SsoMethods } from '../composables/ssoView';

/**
 * Account → CMS sign-in (brief 2026-12-03-cms-sso). Any signed-in person can link their Taxscan CMS account here, so the CMS button
 * on the login page recognises them. The menu shows this screen only while the feature is on; a typed address with it off gets one
 * plain line. A link attempt returns to this page with `?sso=linked` or `?sso_error=<code>`: both are read once and taken off the
 * address, and the user is read again so "Linked" shows without a reload.
 */
const route = useRoute();
const router = useRouter();
const { user, checkSession } = useAuth();

const methods = ref<SsoMethods>(SSO_OFF);
const justLinked = ref(false);
const ssoError = ref<string | null>(null);

const mode = computed(() => user.value?.sso?.mode ?? 'off');
const enabled = computed(() => mode.value !== 'off');
const linked = computed(() => user.value?.sso?.linked === true);
const cmsEmail = computed(() => user.value?.sso?.email ?? null);

onMounted(async () => {
  const code = route.query.sso_error;
  const hadParams = route.query.sso !== undefined || code !== undefined;
  justLinked.value = firstQuery(route.query.sso) === 'linked';
  if (hadParams) {
    const rest = { ...route.query };
    delete rest.sso;
    delete rest.sso_error;
    router.replace({ query: rest });
  }
  // The sentences are the server's (GET /api/auth/methods); a failed read only means no sentence is shown.
  methods.value = await loadMethods();
  ssoError.value = ssoErrorSentence(methods.value, code);
  // A return from the CMS: read the user again so `sso.linked` and the CMS email are current.
  if (justLinked.value || code !== undefined) await checkSession();
});
</script>

<template>
  <main class="page">
    <div class="card" style="max-width: 480px; margin: 60px auto">
      <h1 class="section-title">Sign in with Taxscan CMS</h1>

      <p v-if="!enabled" class="muted">Signing in with the Taxscan CMS isn't turned on for Push.</p>

      <template v-else>
        <div v-if="justLinked && linked" class="banner ok" role="status">
          Your CMS account is linked. You can now sign in to Push with it.
        </div>
        <div v-if="ssoError" class="banner err" role="alert">{{ ssoError }}</div>

        <template v-if="linked">
          <p style="font-size: 14px">
            Linked to your CMS account<template v-if="cmsEmail">, <strong>{{ cmsEmail }}</strong></template
            >.
          </p>
          <p class="muted">An administrator can unlink it, for example if it is the wrong CMS account.</p>
        </template>

        <template v-else>
          <p class="muted" style="font-size: 13px">
            Link your Taxscan CMS account to sign in to Push with the same email, password and six-digit code you use
            there.<template v-if="mode === 'both'"> Your Push password keeps working.</template>
          </p>
          <a class="btn btn-primary sso-btn" :href="ssoStartUrl('link')">Link my CMS account</a>
        </template>
      </template>
    </div>
  </main>
</template>
