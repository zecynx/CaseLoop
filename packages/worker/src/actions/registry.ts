import type { ActionDef } from "./types";

const actions = new Map<string, ActionDef>();

export function registerAction<I, O>(def: ActionDef<I, O>): void {
  if (actions.has(def.name)) {
    throw new Error(`Action already registered: ${def.name}`);
  }
  // The registry is heterogeneous; dispatch revalidates input with the action's
  // own Zod schema, so erasing the generic parameters here is safe.
  actions.set(def.name, def as ActionDef);
}

export function getAction(name: string): ActionDef | undefined {
  return actions.get(name);
}

export function listActions(): Pick<
  ActionDef,
  "name" | "description" | "permission" | "trustDefault" | "input"
>[] {
  return [...actions.values()].map(
    ({ name, description, permission, trustDefault, input }) => ({
      name,
      description,
      permission,
      trustDefault,
      input,
    }),
  );
}
