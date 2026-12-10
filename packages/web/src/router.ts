import {
  createRouter,
  createWebHistory,
  type RouteLocationNormalized,
  type RouteLocationRaw,
} from "vue-router";
import AppLayout from "./layouts/AppLayout.vue";
import AuditPage from "./pages/admin/AuditPage.vue";
import ConnectorsPage from "./pages/admin/ConnectorsPage.vue";
import LlmProvidersPage from "./pages/admin/LlmProvidersPage.vue";
import MembersPage from "./pages/admin/MembersPage.vue";
import QjIntegrationPage from "./pages/admin/QjIntegrationPage.vue";
import TokensPage from "./pages/admin/TokensPage.vue";
import TrustPage from "./pages/admin/TrustPage.vue";
import CaseDetailPage from "./pages/CaseDetailPage.vue";
import CasesPage from "./pages/CasesPage.vue";
import DashboardPage from "./pages/DashboardPage.vue";
import ForbiddenPage from "./pages/ForbiddenPage.vue";
import LandingPage from "./pages/LandingPage.vue";
import LoginPage from "./pages/LoginPage.vue";
import PatrolPage from "./pages/PatrolPage.vue";
import ReportPage from "./pages/ReportPage.vue";
import SetupPage from "./pages/SetupPage.vue";
import { useAuthStore } from "./stores/auth";

export const routes = [
  {
    path: "/",
    name: "landing",
    component: LandingPage,
  },
  {
    path: "/",
    name: "home",
    component: AppLayout,
    // Route records are static so AppLayout's nav computed can resolve them.
    children: [
      {
        path: "dashboard",
        name: "dashboard",
        component: DashboardPage,
      },
      {
        path: "cases",
        name: "cases",
        component: CasesPage,
      },
      {
        path: "cases/:id",
        name: "case-detail",
        component: CaseDetailPage,
      },
      {
        path: "report",
        name: "report",
        component: ReportPage,
      },
      {
        path: "patrol",
        name: "patrol",
        component: PatrolPage,
      },
      {
        path: "admin/connectors",
        name: "admin-connectors",
        component: ConnectorsPage,
      },
      {
        path: "admin/llm-providers",
        name: "admin-llm-providers",
        component: LlmProvidersPage,
      },
      {
        path: "admin/qj-integration",
        name: "admin-qj-integration",
        component: QjIntegrationPage,
      },
      {
        path: "admin/members",
        name: "admin-members",
        component: MembersPage,
      },
      {
        path: "admin/tokens",
        name: "admin-tokens",
        component: TokensPage,
      },
      {
        path: "admin/trust",
        name: "admin-trust",
        component: TrustPage,
      },
      {
        path: "admin/audit",
        name: "admin-audit",
        component: AuditPage,
      },
    ],
  },
  { path: "/login", name: "login", component: LoginPage },
  { path: "/setup", name: "setup", component: SetupPage },
  { path: "/403", name: "forbidden", component: ForbiddenPage },
];

const PUBLIC_PATHS = new Set(["/", "/login", "/setup"]);

export async function requireAuthGuard(
  to: RouteLocationNormalized,
): Promise<boolean | RouteLocationRaw> {
  if (PUBLIC_PATHS.has(to.path)) return true;

  const auth = useAuthStore();
  await auth.fetchMe();
  if (auth.user !== null) return true;

  if (await auth.needsSetup()) return "/setup";
  return { path: "/login", query: { redirect: to.fullPath } };
}

export const router = createRouter({
  history: createWebHistory(),
  routes,
});

router.beforeEach(requireAuthGuard);
