import type {
  CapabilityId,
  ComponentRef,
  Diagnostic,
  LanguageId,
  ReadonlyBytes,
  RelativePosixPath,
  SemVer,
  Sha256Digest,
} from "../shared/types.js";

export type CatalogRelationKind =
  | "includes"
  | "requires"
  | "recommends"
  | "composes"
  | "conflicts";

export interface CatalogRelation {
  readonly kind: CatalogRelationKind;
  readonly target: ComponentRef;
  readonly reason: string;
}

export interface CatalogFile {
  readonly path: RelativePosixPath;
  readonly mode: "100644" | "100755";
  readonly digest: Sha256Digest;
  readonly bytes: ReadonlyBytes;
}

export interface CatalogPayload {
  readonly entry: RelativePosixPath;
  readonly files: readonly CatalogFile[];
}

interface CatalogComponentBase {
  readonly ref: ComponentRef;
  readonly version: SemVer;
  readonly description: string;
  readonly details: string;
  readonly capabilities: readonly CapabilityId[];
  readonly applies: { readonly languages: readonly LanguageId[] } | null;
  readonly relations: readonly CatalogRelation[];
  readonly integrity: {
    readonly definition: Sha256Digest;
    readonly payload: Sha256Digest;
    readonly component: Sha256Digest;
  };
}

export interface CatalogSkillComponent extends CatalogComponentBase {
  readonly kind: "skill";
  readonly trust: "passive";
  readonly payload: CatalogPayload;
}

export interface CatalogVerificationProfileComponent extends CatalogComponentBase {
  readonly kind: "verification-profile";
  readonly trust: "project-write";
  readonly payload: null;
  /** Recommended when a project uses one of its languages; the other profiles are opt-in. */
  readonly recommended: boolean;
  readonly executables: readonly string[];
  readonly inputs: readonly CatalogInputDefinition[];
  readonly checks: readonly CatalogCheck[];
}

/** One deterministic check a verification profile contributes to `railguard check|verify`. */
export interface CatalogCheck {
  readonly id: string;
  readonly kind: string;
  readonly stage: "check" | "verify";
  readonly params: Readonly<Record<string, string | number | boolean>>;
}

export interface CatalogInputDefinition {
  readonly id: string;
  readonly type: "string-list";
  readonly default: readonly string[];
  readonly maxItems?: number;
  readonly itemPattern: string;
}

export interface CatalogGitGateComponent extends CatalogComponentBase {
  readonly kind: "git-gate";
  readonly trust: "local-git-execution";
  readonly payload: null;
  readonly event: "pre-commit" | "pre-push";
  /** At pre-push, `verify` judges the whole repository and `verify-changed` only the change. */
  readonly operation: "check" | "verify" | "verify-changed";
}

export interface CatalogPackComponent extends CatalogComponentBase {
  readonly kind: "pack";
  readonly trust: "passive";
  readonly payload: null;
}

export type CatalogComponent =
  | CatalogSkillComponent
  | CatalogVerificationProfileComponent
  | CatalogGitGateComponent
  | CatalogPackComponent;

export interface CatalogSnapshot {
  readonly revision: SemVer;
  readonly digest: Sha256Digest;
  readonly components: readonly CatalogComponent[];
}

export type CatalogLoadResult =
  | {
      readonly kind: "ready";
      readonly catalog: CatalogSnapshot;
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly kind: "invalid";
      readonly diagnostics: readonly [Diagnostic, ...Diagnostic[]];
    };

export interface Catalog {
  load(): Promise<CatalogLoadResult>;
}
