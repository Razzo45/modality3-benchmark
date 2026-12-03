export interface CraftCliCheck {
  id: string;
  name: string;
  bin: string;
  ok: boolean;
  /** Text the CLI printed, or why it did not answer. */
  response: string;
  fix: string | null;
}

export const CRAFT_CLIS: readonly { id: string; name: string; bin: string }[];

export function checkCraftClis(): CraftCliCheck[];
