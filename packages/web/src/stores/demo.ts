import { defineStore } from "pinia";
import { ref } from "vue";
import { api } from "../api/client";

export interface DemoStatus {
  demo: boolean;
  resetCron?: string;
}

export const useDemoStore = defineStore("demo", () => {
  const demo = ref(false);
  const resetCron = ref<string | null>(null);
  let requested: Promise<void> | null = null;

  async function load(): Promise<void> {
    if (requested === null) {
      requested = (async () => {
        try {
          const status = await api<DemoStatus>("/api/demo/status");
          demo.value = status.demo;
          resetCron.value = status.resetCron ?? null;
        } catch {
          demo.value = false;
          resetCron.value = null;
        }
      })();
    }
    await requested;
  }

  return { demo, resetCron, load };
});
