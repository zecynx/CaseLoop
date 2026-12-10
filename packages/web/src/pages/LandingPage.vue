<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { RouterLink, useRouter } from "vue-router";
import {
  DEMO_PASSWORD,
  GITHUB_URL,
  demoCredentials,
  type DemoRole,
} from "../demo";
import { resolveLandingCta } from "../landing-cta";
import { useAuthStore } from "../stores/auth";
import { useDemoStore } from "../stores/demo";
import ThemeToggle from "../ui/theme/ThemeToggle.vue";
import { useTheme } from "../ui/theme/vue";
import UiButton from "../ui/UiButton.vue";

const { t } = useI18n();
const router = useRouter();
const auth = useAuthStore();
const demoStore = useDemoStore();
const { isDark } = useTheme();

const themeLabel = computed(() =>
  isDark.value ? t("theme.toLight") : t("theme.toDark"),
);
const needsSetup = ref(false);
const entering = ref<DemoRole | null>(null);
const enterError = ref(false);

const cta = computed(() =>
  resolveLandingCta({
    loggedIn: auth.user !== null,
    demo: demoStore.demo,
    needsSetup: needsSetup.value,
  }),
);

const ctaLabel = computed(() => {
  switch (cta.value.kind) {
    case "console":
      return t("page.landing.hero.consoleCta");
    case "setup":
      return t("page.landing.hero.setupCta");
    case "login":
      return t("page.landing.hero.loginCta");
    default:
      return "";
  }
});

const adminDemo = demoCredentials("admin");
const memberDemo = demoCredentials("member");

const timeline = [
  { key: "report", labelKey: "page.landing.hero.caseTimelineReport", state: "done" },
  { key: "enrich", labelKey: "page.landing.hero.caseTimelineEnrich", state: "done" },
  { key: "attribute", labelKey: "page.landing.hero.caseTimelineAttribute", state: "done" },
  { key: "fix", labelKey: "page.landing.hero.caseTimelineFix", state: "done" },
  { key: "regress", labelKey: "page.landing.hero.caseTimelineRegress", state: "done" },
  { key: "recur", labelKey: "page.landing.hero.caseTimelineRecur", state: "active" },
] as const;

const agents = [
  {
    labelKey: "page.landing.hero.casePatrol",
    detailKey: "page.landing.hero.casePatrolDetail",
    tone: "warning",
  },
  {
    labelKey: "page.landing.hero.caseAttribution",
    detailKey: "page.landing.hero.caseAttributionDetail",
    tone: "accent",
  },
  {
    labelKey: "page.landing.hero.caseRegression",
    detailKey: "page.landing.hero.caseRegressionDetail",
    tone: "success",
  },
  {
    labelKey: "page.landing.hero.caseRecurrence",
    detailKey: "page.landing.hero.caseRecurrenceDetail",
    tone: "danger",
  },
] as const;

const loopSteps = [
  { titleKey: "page.landing.loop.step1Title", detailKey: "page.landing.loop.step1Detail" },
  { titleKey: "page.landing.loop.step2Title", detailKey: "page.landing.loop.step2Detail" },
  { titleKey: "page.landing.loop.step3Title", detailKey: "page.landing.loop.step3Detail" },
  { titleKey: "page.landing.loop.step4Title", detailKey: "page.landing.loop.step4Detail" },
  { titleKey: "page.landing.loop.step5Title", detailKey: "page.landing.loop.step5Detail" },
] as const;

const capabilities = [
  { titleKey: "page.landing.capabilities.item1Title", detailKey: "page.landing.capabilities.item1Detail" },
  { titleKey: "page.landing.capabilities.item2Title", detailKey: "page.landing.capabilities.item2Detail" },
  { titleKey: "page.landing.capabilities.item3Title", detailKey: "page.landing.capabilities.item3Detail" },
  { titleKey: "page.landing.capabilities.item4Title", detailKey: "page.landing.capabilities.item4Detail" },
  { titleKey: "page.landing.capabilities.item5Title", detailKey: "page.landing.capabilities.item5Detail" },
  { titleKey: "page.landing.capabilities.item6Title", detailKey: "page.landing.capabilities.item6Detail" },
] as const;

async function enterAs(role: DemoRole): Promise<void> {
  if (entering.value !== null) return;
  entering.value = role;
  enterError.value = false;
  try {
    const { email, password } = demoCredentials(role);
    await auth.login({ email, password });
    await router.push("/dashboard");
  } catch {
    enterError.value = true;
  } finally {
    entering.value = null;
  }
}

async function onCta(): Promise<void> {
  switch (cta.value.kind) {
    case "console":
      await router.push("/dashboard");
      break;
    case "setup":
      await router.push("/setup");
      break;
    case "login":
      await router.push("/login");
      break;
    case "demo":
      break;
  }
}

onMounted(async () => {
  await demoStore.load();
  try {
    await auth.fetchMe();
  } catch {
    // Public page: a failed /me must not block the landing.
  }
  try {
    needsSetup.value = await auth.needsSetup();
  } catch {
    needsSetup.value = false;
  }
});
</script>

<template>
  <div class="landing">
    <header class="landing-nav">
      <div class="nav-inner">
        <RouterLink class="wordmark" to="/">CaseLoop</RouterLink>
        <nav class="nav-links" aria-label="CaseLoop">
          <a class="nav-link" href="#loop">{{ t("page.landing.nav.loop") }}</a>
          <a class="nav-link" href="#agent">{{ t("page.landing.nav.agent") }}</a>
          <a class="nav-link" href="#capabilities">{{ t("page.landing.nav.capabilities") }}</a>
          <a class="nav-link" :href="GITHUB_URL" target="_blank" rel="noopener">
            {{ t("page.landing.nav.github") }}
          </a>
        </nav>
        <div class="nav-actions">
          <ThemeToggle :label="themeLabel" />
          <UiButton
            v-if="cta.kind !== 'demo'"
            variant="primary"
            @click="onCta"
          >
            {{ ctaLabel }}
          </UiButton>
        </div>
      </div>
    </header>

    <main>
      <section class="hero">
        <div class="hero-copy">
          <p class="kicker">{{ t("page.landing.hero.kicker") }}</p>
          <h1>{{ t("page.landing.hero.title") }}</h1>
          <p class="hero-subtitle">{{ t("page.landing.hero.subtitle") }}</p>

          <div v-if="cta.kind === 'demo'" class="hero-actions">
            <UiButton
              :disabled="entering !== null"
              @click="enterAs('admin')"
            >
              {{ t("page.landing.hero.adminCta") }}
            </UiButton>
            <UiButton
              variant="secondary"
              :disabled="entering !== null"
              @click="enterAs('member')"
            >
              {{ t("page.landing.hero.memberCta") }}
            </UiButton>
          </div>
          <div v-else class="hero-actions">
            <UiButton @click="onCta">{{ ctaLabel }}</UiButton>
          </div>

          <p v-if="enterError" class="hero-error" role="alert">
            {{ t("page.landing.hero.enterError") }}
          </p>
          <p v-if="cta.kind === 'demo'" class="demo-hint">
            {{
              t("page.landing.hero.demoHint", {
                email: adminDemo.email,
                password: DEMO_PASSWORD,
              })
            }}
          </p>
          <a
            class="github-link"
            :href="GITHUB_URL"
            target="_blank"
            rel="noopener"
          >
            {{ t("page.landing.hero.github") }}
          </a>
        </div>

        <aside class="case-card" aria-label="Demo case">
          <div class="case-card__top">
            <span class="mono">{{ t("page.landing.hero.caseLabel") }}</span>
            <span class="case-status">{{ t("page.landing.hero.caseStatus") }}</span>
          </div>
          <h2>{{ t("page.landing.hero.caseQuery") }}</h2>
          <p class="case-title">{{ t("page.landing.hero.caseTitle") }}</p>
          <p class="case-meta">{{ t("page.landing.hero.caseMeta") }}</p>

          <ol class="case-timeline">
            <li
              v-for="step in timeline"
              :key="step.key"
              class="case-step"
              :class="`case-step--${step.state}`"
            >
              <span class="case-dot" />
              <span>{{ t(step.labelKey) }}</span>
            </li>
          </ol>

          <ul class="agent-list">
            <li v-for="agent in agents" :key="agent.labelKey" class="agent-row">
              <span class="agent-name">{{ t(agent.labelKey) }}</span>
              <span class="agent-detail" :class="`agent-detail--${agent.tone}`">
                {{ t(agent.detailKey) }}
              </span>
            </li>
          </ul>
          <p class="case-footer">{{ t("page.landing.hero.caseFooter") }}</p>
        </aside>
      </section>

      <section id="loop" class="section">
        <div class="section-head">
          <h2>{{ t("page.landing.loop.title") }}</h2>
          <p>{{ t("page.landing.loop.subtitle") }}</p>
        </div>
        <ol class="loop-steps">
          <li v-for="(step, index) in loopSteps" :key="step.titleKey" class="loop-step">
            <span class="loop-index">{{ String(index + 1).padStart(2, "0") }}</span>
            <h3>{{ t(step.titleKey) }}</h3>
            <p>{{ t(step.detailKey) }}</p>
          </li>
        </ol>
      </section>

      <section id="agent" class="section agent-section">
        <div class="section-head">
          <h2>{{ t("page.landing.agent.title") }}</h2>
          <p>{{ t("page.landing.agent.subtitle") }}</p>
        </div>
        <div class="agent-grid">
          <div class="code-panel">
            <p class="code-title">{{ t("page.landing.agent.codeTitle") }}</p>
            <pre><code><span class="code-comment">{{ t("page.landing.agent.codeComment") }}</span>
{{ t("page.landing.agent.codeApi") }}

<span class="code-comment"># MCP</span>
{{ t("page.landing.agent.codeMcp") }}

<span class="code-comment"># CLI</span>
{{ t("page.landing.agent.codeCli") }}</code></pre>
          </div>
          <ul class="agent-bullets">
            <li>{{ t("page.landing.agent.bullet1") }}</li>
            <li>{{ t("page.landing.agent.bullet2") }}</li>
            <li>{{ t("page.landing.agent.bullet3") }}</li>
          </ul>
        </div>
      </section>

      <section id="capabilities" class="section">
        <div class="section-head">
          <h2>{{ t("page.landing.capabilities.title") }}</h2>
        </div>
        <dl class="capability-list">
          <div v-for="item in capabilities" :key="item.titleKey" class="capability">
            <dt>{{ t(item.titleKey) }}</dt>
            <dd>{{ t(item.detailKey) }}</dd>
          </div>
        </dl>
      </section>

      <section class="closing">
        <h2>{{ t("page.landing.hero.title") }}</h2>
        <div v-if="cta.kind === 'demo'" class="closing-actions">
          <UiButton :disabled="entering !== null" @click="enterAs('admin')">
            {{ t("page.landing.hero.adminCta") }}
          </UiButton>
          <UiButton
            variant="secondary"
            :disabled="entering !== null"
            @click="enterAs('member')"
          >
            {{ t("page.landing.hero.memberCta") }}
          </UiButton>
        </div>
        <div v-else class="closing-actions">
          <UiButton @click="onCta">{{ ctaLabel }}</UiButton>
        </div>
        <p v-if="cta.kind === 'demo'" class="demo-hint">
          {{ memberDemo.email }} · {{ t("page.landing.hero.caseFooter") }}
        </p>
      </section>
    </main>

    <footer class="landing-footer">
      <p>{{ t("page.landing.footer.tagline") }}</p>
      <div class="footer-links">
        <a :href="GITHUB_URL" target="_blank" rel="noopener">
          {{ t("page.landing.footer.github") }}
        </a>
        <span>{{ t("page.landing.footer.license") }}</span>
        <RouterLink to="/">{{ t("page.landing.footer.demo") }}</RouterLink>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.landing {
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
}

.landing-nav {
  position: sticky;
  top: 0;
  z-index: 20;
  border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(10px);
}

.nav-inner {
  max-width: 1120px;
  margin: 0 auto;
  min-height: 4rem;
  padding: 0 1.5rem;
  display: flex;
  align-items: center;
  gap: 2rem;
}

.wordmark {
  color: var(--text);
  font-size: 1.05rem;
  font-weight: 800;
  letter-spacing: -0.02em;
  text-decoration: none;
}

.nav-links {
  display: flex;
  align-items: center;
  gap: 1.25rem;
  margin-left: auto;
}

.nav-link {
  color: var(--text-muted);
  font-size: 0.875rem;
  text-decoration: none;
}

.nav-link:hover {
  color: var(--text);
}

.nav-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.hero {
  max-width: 1120px;
  margin: 0 auto;
  padding: 5.5rem 1.5rem 4.5rem;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 4.5rem;
  align-items: center;
}

.kicker {
  margin: 0 0 1.25rem;
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  letter-spacing: 0.02em;
}

.hero h1 {
  margin: 0;
  max-width: 12ch;
  font-size: clamp(2.75rem, 6vw, 4.75rem);
  line-height: 1.02;
  letter-spacing: -0.045em;
  font-weight: 800;
}

.hero-subtitle {
  max-width: 54ch;
  margin: 1.5rem 0 0;
  color: var(--text-muted);
  font-size: 1.05rem;
  line-height: 1.7;
}

.hero-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 2rem;
}

.hero-error {
  margin: 1rem 0 0;
  color: var(--danger);
  font-size: 0.875rem;
}

.demo-hint {
  margin: 0.9rem 0 0;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  line-height: 1.6;
}

.github-link {
  display: inline-block;
  margin-top: 1.5rem;
  color: var(--text-muted);
  font-size: 0.875rem;
  text-decoration: underline;
  text-underline-offset: 3px;
}

.github-link:hover {
  color: var(--text);
}

.case-card {
  border: 1px solid var(--line-strong);
  background: var(--surface);
  padding: 1.25rem;
  box-shadow: var(--shadow-sm);
}

.case-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.mono {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 0.7rem;
  letter-spacing: 0.02em;
}

.case-status {
  padding: 0.2rem 0.5rem;
  background: var(--danger-soft);
  color: var(--danger-on-tint);
  font-size: 0.75rem;
  font-weight: 700;
}

.case-card h2 {
  margin: 1.25rem 0 0;
  font-size: 1.6rem;
  letter-spacing: -0.03em;
}

.case-title {
  margin: 0.35rem 0 0;
  color: var(--text-muted);
  font-size: 0.9rem;
}

.case-meta {
  margin: 0.9rem 0 0;
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 0.7rem;
}

.case-timeline {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 0.3rem;
  margin: 1.5rem 0 0;
  padding: 0;
  border-top: 1px solid var(--line);
  padding-top: 1rem;
  overflow-x: auto;
}

.case-step {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  color: var(--text-faint);
  font-size: 0.7rem;
  white-space: nowrap;
}

.case-step + .case-step::before {
  content: "";
  width: 0.9rem;
  height: 1px;
  background: var(--line-strong);
}

.case-dot {
  width: 0.45rem;
  height: 0.45rem;
  background: var(--line-strong);
}

.case-step--done {
  color: var(--text-muted);
}

.case-step--done .case-dot {
  background: var(--success);
}

.case-step--active {
  color: var(--danger-on-tint);
  font-weight: 700;
}

.case-step--active .case-dot {
  background: var(--danger);
}

.agent-list {
  list-style: none;
  margin: 1.25rem 0 0;
  padding: 0;
  border-top: 1px solid var(--line);
}

.agent-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.55rem 0;
  border-bottom: 1px solid var(--line);
}

.agent-name {
  font-size: 0.78rem;
  font-weight: 600;
}

.agent-detail {
  color: var(--text-faint);
  font-family: var(--font-mono);
  font-size: 0.68rem;
  text-align: right;
}

.agent-detail--warning { color: var(--warning-on-tint); }
.agent-detail--accent { color: var(--accent-on-tint); }
.agent-detail--success { color: var(--success-on-tint); }
.agent-detail--danger { color: var(--danger-on-tint); }

.case-footer {
  margin: 0.9rem 0 0;
  color: var(--text-faint);
  font-size: 0.7rem;
}

.section {
  max-width: 1120px;
  margin: 0 auto;
  padding: 4.5rem 1.5rem;
  border-top: 1px solid var(--line);
}

.section-head {
  max-width: 640px;
}

.section-head h2 {
  margin: 0;
  font-size: clamp(1.8rem, 3vw, 2.6rem);
  letter-spacing: -0.035em;
  line-height: 1.1;
}

.section-head p {
  margin: 1rem 0 0;
  color: var(--text-muted);
  font-size: 0.98rem;
  line-height: 1.7;
}

.loop-steps {
  list-style: none;
  margin: 3rem 0 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 0;
  border-top: 1px solid var(--line-strong);
}

.loop-step {
  padding: 1.25rem 1rem 0 0;
  border-right: 1px solid var(--line);
}

.loop-step:last-child {
  border-right: none;
  padding-right: 0;
}

.loop-step + .loop-step {
  padding-left: 1rem;
}

.loop-index {
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 0.7rem;
}

.loop-step h3 {
  margin: 0.8rem 0 0;
  font-size: 1rem;
}

.loop-step p {
  margin: 0.5rem 0 0;
  color: var(--text-muted);
  font-size: 0.82rem;
  line-height: 1.6;
}

.agent-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 3rem;
  margin-top: 2.5rem;
  align-items: start;
}

.code-panel {
  border: 1px solid var(--line-strong);
  background: var(--surface-raised);
  padding: 1.1rem 1.25rem;
}

.code-title {
  margin: 0 0 0.9rem;
  color: var(--text-muted);
  font-size: 0.78rem;
  font-weight: 600;
}

.code-panel pre {
  margin: 0;
  overflow-x: auto;
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 0.78rem;
  line-height: 1.8;
}

.code-comment {
  color: var(--text-faint);
}

.agent-bullets {
  list-style: none;
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--line-strong);
}

.agent-bullets li {
  padding: 1rem 0;
  border-bottom: 1px solid var(--line);
  color: var(--text-muted);
  font-size: 0.9rem;
  line-height: 1.6;
}

.capability-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  margin: 2.5rem 0 0;
  border-top: 1px solid var(--line-strong);
}

.capability {
  padding: 1.25rem 1.5rem 1.25rem 0;
  border-bottom: 1px solid var(--line);
}

.capability:nth-child(even) {
  padding-left: 1.5rem;
  border-left: 1px solid var(--line);
}

.capability dt {
  font-size: 0.95rem;
  font-weight: 700;
}

.capability dd {
  margin: 0.45rem 0 0;
  color: var(--text-muted);
  font-size: 0.85rem;
  line-height: 1.6;
}

.closing {
  max-width: 1120px;
  margin: 0 auto;
  padding: 5rem 1.5rem;
  border-top: 1px solid var(--line);
}

.closing h2 {
  max-width: 14ch;
  margin: 0;
  font-size: clamp(2rem, 4vw, 3.4rem);
  letter-spacing: -0.04em;
  line-height: 1.05;
}

.closing-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 1.75rem;
}

.landing-footer {
  max-width: 1120px;
  margin: 0 auto;
  padding: 1.5rem;
  border-top: 1px solid var(--line);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  color: var(--text-faint);
  font-size: 0.78rem;
}

.landing-footer p {
  margin: 0;
}

.footer-links {
  display: flex;
  align-items: center;
  gap: 1rem;
}

.footer-links a {
  color: var(--text-muted);
  text-decoration: none;
}

.footer-links a:hover {
  color: var(--text);
}

@media (max-width: 900px) {
  .hero {
    grid-template-columns: 1fr;
    gap: 3rem;
    padding-top: 4rem;
  }

  .hero h1 {
    max-width: 16ch;
  }

  .loop-steps {
    grid-template-columns: 1fr;
  }

  .loop-step,
  .loop-step + .loop-step {
    padding: 1rem 0;
    border-right: none;
    border-bottom: 1px solid var(--line);
  }

  .loop-step:last-child {
    border-bottom: none;
  }

  .agent-grid,
  .capability-list {
    grid-template-columns: 1fr;
  }

  .capability:nth-child(even) {
    padding-left: 0;
    border-left: none;
  }
}

@media (max-width: 720px) {
  .nav-links {
    display: none;
  }

  .nav-inner {
    gap: 1rem;
  }

  .nav-actions {
    margin-left: auto;
  }

  .hero {
    padding-top: 3rem;
  }

  .hero h1 {
    font-size: clamp(2.4rem, 12vw, 3.4rem);
  }
}
</style>
