import { createRouter, createWebHistory, type RouteLocationNormalized } from 'vue-router';
import { useAuth } from './composables/useAuth';
import Login from './views/Login.vue';
import Compose from './views/Compose.vue';
import Campaigns from './views/Campaigns.vue';
import Review from './views/Review.vue';
import Queue from './views/Queue.vue';
import Guide from './views/Guide.vue';
import Reports from './views/Reports.vue';
import Digests from './views/Digests.vue';
import Ads from './views/Ads.vue';
import Templates from './views/Templates.vue';
import Today from './views/Today.vue';
import ChangePassword from './views/ChangePassword.vue';
import Account from './views/Account.vue';
import AcceptInvite from './views/AcceptInvite.vue';
import ForgotPassword from './views/ForgotPassword.vue';
import ResetPassword from './views/ResetPassword.vue';
import EmailCode from './views/EmailCode.vue';
import Users from './views/Users.vue';
import Activity from './views/Activity.vue';
import WhatsApp from './views/WhatsApp.vue';
import WhatsAppPremium from './views/WhatsAppPremium.vue';
import WhatsAppDevices from './views/WhatsAppDevices.vue';
import LinkedIn from './views/LinkedIn.vue';
import Facebook from './views/Facebook.vue';
import Telegram from './views/Telegram.vue';

// Vite injects BASE_URL to match vite.config.ts → `/` in dev, `/admin/`
// in prod build. Vue Router's base then matches the public path so links
// and navigation work transparently in both modes.
export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/login', name: 'login', component: Login, meta: { public: true } },
    {
      path: '/accept-invite',
      name: 'accept-invite',
      component: AcceptInvite,
      meta: { public: true },
    },
    // "Forgot password?" and "Email me a code" (brief 2026-12-10-forgot-password-email-code): public like /login. Each page asks
    // /api/auth/methods and says plainly that it is not available here when its door is off. A signed-in visitor is left alone.
    { path: '/forgot-password', name: 'forgot-password', component: ForgotPassword, meta: { public: true } },
    { path: '/reset-password', name: 'reset-password', component: ResetPassword, meta: { public: true } },
    { path: '/email-code', name: 'email-code', component: EmailCode, meta: { public: true } },
    {
      path: '/change-password',
      name: 'change-password',
      component: ChangePassword,
    },
    // Account → CMS sign-in ("Sign in with Taxscan CMS"): any signed-in role. The menu item shows only while the server's SSO switch
    // is on; the screen itself says so plainly when it is reached with the switch off.
    { path: '/account', name: 'account', component: Account },
    // Today is the landing screen (brief 2026-12-03-today-screen); the retired Dashboard's address still lands there.
    { path: '/', redirect: '/today' },
    { path: '/dashboard', redirect: '/today' },
    { path: '/today', name: 'today', component: Today },
    { path: '/compose', name: 'compose', component: Compose },
    { path: '/review', name: 'review', component: Review },
    { path: '/queue', name: 'queue', component: Queue },
    { path: '/campaigns', name: 'campaigns', component: Campaigns },
    // WhatsApp channel queue: hidden (menu) and bounced (route) unless /api/auth/me says the flag is on.
    { path: '/whatsapp', name: 'whatsapp', component: WhatsApp, meta: { feature: 'whatsappQueue' } },
    // WhatsApp "Premium group" list (every article of the last 48 hours): its own switch, independent of the channel queue.
    { path: '/whatsapp-premium', name: 'whatsapp-premium', component: WhatsAppPremium, meta: { feature: 'whatsappPremium' } },
    // WhatsApp Devices (brief 2026-12-10-whatsapp-devices): each phone's own list, ads and repost requests. Its own switch.
    { path: '/whatsapp-devices', name: 'whatsapp-devices', component: WhatsAppDevices, meta: { feature: 'whatsappDevices' } },
    { path: '/linkedin', name: 'linkedin', component: LinkedIn, meta: { feature: 'linkedinPosting' } },
    { path: '/facebook', name: 'facebook', component: Facebook, meta: { feature: 'facebookPosting' } },
    { path: '/telegram', name: 'telegram', component: Telegram, meta: { feature: 'telegramPosting' } },
    { path: '/reports', name: 'reports', component: Reports },
    { path: '/digests', name: 'digests', component: Digests },
    // Digest house ads (task 9) and templates (task 10): every signed-in user, like the API behind them (owner, 29 Oct).
    { path: '/ads', name: 'ads', component: Ads },
    { path: '/templates', name: 'templates', component: Templates },
    {
      path: '/users',
      name: 'users',
      component: Users,
      meta: { roles: ['ADMIN'] },
    },
    // The audit log: ADMIN only (owner, 29 Oct), like the API behind it. A PUBLISHER is bounced to Today, as for /users.
    { path: '/activity', name: 'activity', component: Activity, meta: { roles: ['ADMIN'] } },
    { path: '/guide', name: 'guide', component: Guide },
  ],
});

router.beforeEach(async (to: RouteLocationNormalized) => {
  const { user, isAuthed, ready, checkSession } = useAuth();

  // First navigation after page load / hard refresh — wait for the
  // server to validate the cookie before deciding where to send the user.
  if (!ready.value) {
    await checkSession();
  }

  if (to.meta.public) {
    // Already logged in? Bounce away from /login.
    if (isAuthed.value && to.name === 'login') {
      // If the temp-password reset flag is still set, take them to the
      // forced-change route; otherwise to Today.
      return user.value?.passwordResetRequired
        ? { name: 'change-password' }
        : { name: 'today' };
    }
    return true;
  }

  if (!isAuthed.value) {
    return { name: 'login', query: { next: to.fullPath } };
  }

  // Forced password change gate. Anyone whose row has
  // passwordResetRequired=true (set by /api/users/:id/reset-password)
  // is funnelled to /change-password and cannot navigate elsewhere
  // until they change it. The /change-password route is reachable so
  // they can complete the flow.
  if (user.value?.passwordResetRequired && to.name !== 'change-password') {
    return { name: 'change-password' };
  }

  // Role gate (Phase 6): routes with meta.roles only admit users whose
  // role is in the list. A PUBLISHER visiting /users gets bounced to
  // Today rather than seeing a forbidden error.
  const routeRoles = to.meta.roles as string[] | undefined;
  if (routeRoles && routeRoles.length > 0) {
    const role = user.value?.role ?? '';
    if (!routeRoles.includes(role)) {
      return { name: 'today' };
    }
  }

  // Feature gate: a route behind a server flag sends everyone home while the flag is off.
  const feature = to.meta.feature as 'whatsappQueue' | 'whatsappPremium' | 'whatsappDevices' | 'linkedinPosting' | 'facebookPosting' | 'telegramPosting' | undefined;
  if (feature && user.value?.features?.[feature] !== true) {
    return { name: 'today' };
  }

  return true;
});
