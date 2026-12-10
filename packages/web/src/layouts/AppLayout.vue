<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRouter } from "vue-router";
import { useTheme } from "../ui/theme/vue";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { useAuthStore, type Role } from "../stores/auth";
import { useDemoStore } from "../stores/demo";
import UiBadge from "../ui/UiBadge.vue";
import UiButton from "../ui/UiButton.vue";
import UiCard from "../ui/UiCard.vue";

interface NavItem {
  to: string;
  labelKey: string;
  roles: Role[];
}

// UX-only filtering: the worker still enforces every permission.
const NAV_ITEMS: NavItem[] = [
  {
    to: "/dashboard",
    labelKey: "layout.nav.home",
    roles: ["tenant_admin", "member", "viewer"],
  },
  {
    to: "/cases",
    labelKey: "layout.nav.cases",
    roles: ["tenant_admin", "member", "viewer"],
  },
  {
    to: "/report",
    labelKey: "layout.nav.report",
    // Viewer is read-only; the worker enforces the same on case.create.
    roles: ["tenant_admin", "member"],
  },
  {
    to: "/patrol",
    labelKey: "layout.nav.patrol",
    // Viewer is read-only; the page renders without mutation controls.
    roles: ["tenant_admin", "member"],
  },
  {
    to: "/admin/connectors",
    labelKey: "layout.nav.connectors",
    roles: ["tenant_admin"],
  },
  {
    to: "/admin/llm-providers",
    labelKey: "layout.nav.llmProviders",
    roles: ["tenant_admin"],
  },
  {
    to: "/admin/qj-integration",
    labelKey: "layout.nav.qjIntegration",
    roles: ["tenant_admin"],
  },
  {
    to: "/admin/members",
    labelKey: "layout.nav.members",
    roles: ["tenant_admin"],
  },
  {
    to: "/admin/tokens",
    labelKey: "layout.nav.tokens",
    roles: ["tenant_admin", "member"],
  },
  {
    to: "/admin/trust",
    labelKey: "layout.nav.trust",
    roles: ["tenant_admin"],
  },
  {
    to: "/admin/audit",
    labelKey: "layout.nav.audit",
    roles: ["tenant_admin"],
  },
];

const { t } = useI18n();
const router = useRouter();
const auth = useAuthStore();
const demoStore = useDemoStore();
const { isDark } = useTheme();
const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);

onMounted(() => {
  void demoStore.load();
});

const navItems = computed(() => {
  const role = auth.role;
  if (role === null) return [];
  // Admin entries render as soon as Task 11 mounts their routes, so the shell
  // never exposes dead links.
  return NAV_ITEMS.filter(
    (item) =>
      item.roles.includes(role) &&
      router.resolve(item.to).matched.length > 0,
  );
});

async function logout() {
  await auth.logout();
  await router.push("/login");
}
</script>

<template>
  <div class="app-shell">
    <header class="app-header">
      <RouterLink class="brand" to="/dashboard">{{ t("layout.appName") }}</RouterLink>
      <div
        class="user-menu"
        role="group"
        :aria-label="t('layout.userMenu')"
      >
        <ThemeToggle :label="themeLabel" />
        <div class="user-menu__identity">
          <span class="user-menu__name">{{ auth.user?.name }}</span>
          <span class="user-menu__tenant">{{ auth.tenant?.name }}</span>
        </div>
        <UiBadge v-if="auth.role" tone="accent">
          {{ t(`layout.roles.${auth.role}`) }}
        </UiBadge>
        <UiButton variant="secondary" @click="logout">
          {{ t("layout.logout") }}
        </UiButton>
      </div>
    </header>
    <div v-if="demoStore.demo" class="demo-banner" role="status">
      <span>{{ t("layout.demo.banner") }}</span>
      <RouterLink to="/">{{ t("layout.demo.back") }}</RouterLink>
    </div>
    <div class="app-body">
      <aside class="app-sidebar">
        <nav class="app-nav" :aria-label="t('layout.nav.title')">
          <p class="app-nav__title">{{ t("layout.nav.title") }}</p>
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            class="app-nav__link"
          >
            {{ t(item.labelKey) }}
          </RouterLink>
        </nav>
      </aside>
      <main class="app-main">
        <router-view v-slot="{ Component }">
          <component :is="Component" v-if="Component" />
          <UiCard v-else :title="t('page.home.title')">
            <p class="home-welcome">
              {{ t("page.home.welcome", { name: auth.user?.name ?? "" }) }}
            </p>
            <p class="home-description">{{ t("page.home.description") }}</p>
          </UiCard>
        </router-view>
      </main>
    </div>
  </div>
</template>

<style scoped>
.app-shell {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.app-header {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-height: 3.5rem;
  padding: 0 1.25rem;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.brand {
  color: var(--fg);
  font-size: 1rem;
  font-weight: 700;
  letter-spacing: 0.01em;
  text-decoration: none;
}

.user-menu {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.user-menu__identity {
  display: grid;
  line-height: 1.2;
  text-align: right;
}

.user-menu__name {
  font-size: 0.875rem;
  font-weight: 600;
}

.user-menu__tenant {
  color: var(--fg-muted);
  font-size: 0.75rem;
}

.demo-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.55rem 1.25rem;
  border-bottom: 1px solid var(--line);
  background: var(--warning-soft);
  color: var(--warning-on-tint);
  font-size: 0.8rem;
}

.demo-banner a {
  color: inherit;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.app-body {
  flex: 1;
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
}

.app-sidebar {
  padding: 1rem 0.75rem;
  border-right: 1px solid var(--border);
}

.app-nav {
  display: grid;
  gap: 0.25rem;
}

.app-nav__title {
  margin: 0.25rem 0.5rem 0.5rem;
  color: var(--fg-muted);
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.app-nav__link {
  padding: 0.5rem 0.6rem;
  border-radius: var(--radius-sm);
  color: var(--fg-muted);
  font-size: 0.9rem;
  text-decoration: none;
}

.app-nav__link:hover {
  background: var(--surface-hover);
  color: var(--fg);
}

.app-nav__link.router-link-exact-active {
  background: var(--surface-hover);
  color: var(--fg);
  font-weight: 600;
}

.app-main {
  min-width: 0;
  padding: 1.5rem;
}

.home-welcome {
  margin: 0 0 0.5rem;
  font-weight: 600;
}

.home-description {
  margin: 0;
  color: var(--fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}

@media (max-width: 720px) {
  .app-body {
    grid-template-columns: 1fr;
  }

  .app-sidebar {
    border-right: none;
    border-bottom: 1px solid var(--border);
  }

  .app-nav {
    grid-auto-flow: column;
    justify-content: start;
    overflow-x: auto;
  }

  .app-nav__title {
    display: none;
  }

  .user-menu__identity {
    display: none;
  }
}
</style>
