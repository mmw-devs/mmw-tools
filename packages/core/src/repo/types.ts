/**
 * Configuration passed to repository and PR tool functions.
 *
 * Extracted into its own module so tool files and broker clients never form
 * circular imports with the runtime entry.
 */
export interface RepoToolConfig {
  repo?: string;
  workingDir: string;
  repoUrl: string;
  repoOwner: string;
  repoName: string;
  baseBranch: string;
  branchPrefix: string;
  allowlistPaths: string[];
  denylistPaths: string[];
  preflight: { cmd: string; timeoutSeconds: number };
  bootstrap: { cmd: string; whenMissing: string; timeoutSeconds: number };
  githubToken: string | null;
  brokerUrl: string;
  writeAuthFile: string;
  /** When true, mutating tools refuse instead of falling back to local git/REST. */
  requireBrokerWrites?: boolean;
}
