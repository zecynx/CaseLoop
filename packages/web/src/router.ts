import { h } from "vue";
import {
  createRouter,
  createWebHistory,
  type RouteLocationNormalized,
  type RouteLocationRaw,
} from "vue-router";
import { useAuthStore } from "./stores/auth";

// Task 10 replaces these placeholders with the real setup, login and shell pages.
const PlaceholderPage = () => h("div");

export const routes = [
  { path: "/", name: "home", component: PlaceholderPage },
  { path: "/login", name: "login", component: PlaceholderPage },
  { path: "/setup", name: "setup", component: PlaceholderPage },
  { path: "/403", name: "forbidden", component: PlaceholderPage },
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
