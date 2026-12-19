import { registeredStackAdapters } from "../../src/adapters/stack/registry.js";
import type { LanguageId } from "../../src/domain/shared/types.js";

/** The languages the engine detects, as the composition root hands them to the catalog. */
export function registeredLanguages(): LanguageId[] {
  return registeredStackAdapters().map((adapter) => adapter.id);
}
